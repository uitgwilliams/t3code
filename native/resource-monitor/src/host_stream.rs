use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    io::{self, Write},
    path::Path,
    time::{Duration, Instant},
};
use sysinfo::{Networks, System};

const MAX_LINE_BYTES: usize = 64 * 1024;
const TOP_PROCESSES: usize = 40;
const MAX_PROCESSES: usize = 60;

pub fn arguments() -> Option<Vec<OsString>> {
    let mut args: Vec<_> = std::env::args_os().skip(1).collect();
    let mode = args.iter().position(|arg| arg == "--host-stream")?;
    args.remove(mode);
    Some(args)
}

#[derive(Debug, PartialEq)]
struct Options {
    interval_ms: u64,
    summary: bool,
    interface: Option<String>,
    once: bool,
}

impl Options {
    fn parse(args: impl IntoIterator<Item = OsString>) -> io::Result<Self> {
        let mut options = Self {
            interval_ms: 2000,
            summary: false,
            interface: None,
            once: false,
        };
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            match arg.to_str() {
                Some("--interval-ms") => {
                    options.interval_ms = args
                        .next()
                        .and_then(|value| value.to_str()?.parse().ok())
                        .filter(|value| (1000..=60_000).contains(value))
                        .ok_or_else(|| io::Error::other("--interval-ms requires 1000..60000"))?;
                }
                Some("--interface") => {
                    options.interface = Some(
                        args.next()
                            .and_then(|value| value.into_string().ok())
                            .filter(|name| !name.is_empty() && !name.starts_with("--"))
                            .ok_or_else(|| io::Error::other("--interface requires a name"))?,
                    );
                }
                Some("--summary") => options.summary = true,
                Some("--once") => options.once = true,
                _ => return Err(io::Error::other("unknown host-stream argument")),
            }
        }
        Ok(options)
    }
}

pub fn run(args: Vec<OsString>) -> io::Result<()> {
    let options = Options::parse(args)?;
    #[cfg(unix)]
    {
        extern "C" fn terminate(_: libc::c_int) {
            // _exit is async-signal-safe. Each completed frame has already been flushed.
            unsafe { libc::_exit(0) }
        }
        if unsafe { libc::signal(libc::SIGTERM, terminate as *const () as libc::sighandler_t) }
            == libc::SIG_ERR
        {
            return Err(io::Error::last_os_error());
        }
    }

    let interval = Duration::from_millis(options.interval_ms);
    let mut sampler = Sampler::default();
    let mut stdout = io::stdout().lock();
    loop {
        let started = Instant::now();
        let line = encode(sampler.sample(&options, started)?);
        match stdout.write_all(&line).and_then(|()| stdout.flush()) {
            Err(error) if error.kind() == io::ErrorKind::BrokenPipe => return Ok(()),
            result => result?,
        }
        if options.once || stdout_closed(interval.saturating_sub(started.elapsed()))? {
            return Ok(());
        }
    }
}

fn stdout_closed(wait: Duration) -> io::Result<bool> {
    #[cfg(unix)]
    {
        let mut fd = libc::pollfd {
            fd: libc::STDOUT_FILENO,
            events: 0,
            revents: 0,
        };
        let deadline = Instant::now() + wait;
        loop {
            // A pipe reports HUP/ERR even with no requested events. No read end or stdin is needed.
            let timeout = deadline.saturating_duration_since(Instant::now());
            let status = unsafe { libc::poll(&mut fd, 1, timeout.as_millis() as libc::c_int) };
            if status >= 0 {
                return Ok(status > 0);
            }
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
    #[cfg(not(unix))]
    {
        std::thread::sleep(wait);
        Ok(false)
    }
}

fn encode(mut frame: Value) -> Vec<u8> {
    loop {
        let mut line = serde_json::to_vec(&frame).expect("JSON value");
        if line.len() < MAX_LINE_BYTES {
            line.push(b'\n');
            return line;
        }
        // Keep the fixed schema and prefer the host metrics over individual rows.
        let reduced = ["processes", "cpu", "disks"].into_iter().any(|key| {
            let rows = if key == "cpu" {
                &mut frame[key]["cores"]
            } else {
                &mut frame[key]
            };
            rows.as_array_mut().and_then(Vec::pop).is_some()
        });
        assert!(reduced, "bounded host fields exceed the frame limit");
    }
}

type Bytes = (u64, u64);

#[derive(Default)]
struct Sampler {
    platform: platform::Sampler,
    networks: Networks,
    at: Option<Instant>,
    network: Option<(String, Bytes)>,
    disks: HashMap<String, Bytes>,
    processes: HashMap<(u32, u64), u64>,
}

impl Sampler {
    fn sample(&mut self, options: &Options, now: Instant) -> io::Result<Value> {
        let elapsed = self
            .at
            .replace(now)
            .map(|previous| (now - previous).as_secs_f64());
        let cpu = self.platform.cpu(elapsed.is_some());
        let memory = self.platform.memory()?;
        let uptime = System::uptime();
        let disks = self.platform.disks();
        let mut previous_disks = std::mem::take(&mut self.disks);
        let disks: Vec<_> = disks
            .into_iter()
            .map(|disk| {
                let previous = previous_disks.remove(&disk.device);
                let (read, write) = byte_rates(previous, disk.io, elapsed);
                if let Some(counters) = disk.io {
                    self.disks.insert(disk.device.clone(), counters);
                }
                json!({
                    "mount": super::truncate_utf8(disk.mount, 1024),
                    "device": super::truncate_utf8(disk.device, 128),
                    "totalBytes": disk.total, "usedBytes": disk.used, "freeBytes": disk.free,
                    "readBytesPerSec": read, "writeBytesPerSec": write
                })
            })
            .collect();
        let network = self.network(options.interface.as_deref(), elapsed);
        let processes = if options.summary {
            None
        } else {
            self.processes(platform::processes(), elapsed)
        };
        Ok(json!({
            "version": 1, "type": "sample", "sampledAtMs": super::unix_time_ms(),
            "intervalMs": options.interval_ms,
            "os": match std::env::consts::OS { "linux" => "linux", "macos" => "darwin", _ => "other" },
            "arch": match std::env::consts::ARCH { "x86_64" => "x64", "aarch64" => "arm64", _ => "other" },
            "cpuModel": cpu.model.map(|name| super::truncate_utf8(name, 128)),
            "uptimeSec": (uptime > 0).then_some(uptime),
            "loadAvg": load_average(),
            "cpu": cpu.fields, "memory": memory, "pressure": platform::pressure(),
            "disks": disks, "network": network, "processes": processes
        }))
    }

    fn network(&mut self, interface: Option<&str>, elapsed: Option<f64>) -> Option<Value> {
        let previous = self.network.take();
        let interface = interface
            .map(str::to_owned)
            .or_else(platform::default_interface)?;
        self.networks.refresh(true);
        let reading = self.networks.get(&interface)?;
        let totals = (reading.total_received(), reading.total_transmitted());
        let previous = previous
            .filter(|(name, _)| *name == interface)
            .map(|(_, totals)| totals);
        let (rx, tx) = byte_rates(previous, Some(totals), elapsed);
        let result = json!({
            "interface": interface, "rxBytesPerSec": rx, "txBytesPerSec": tx,
            "rxTotalBytes": totals.0, "txTotalBytes": totals.1
        });
        self.network = Some((interface, totals));
        Some(result)
    }

    fn processes(
        &mut self,
        processes: Option<Vec<Process>>,
        elapsed: Option<f64>,
    ) -> Option<Vec<Value>> {
        let previous = std::mem::take(&mut self.processes);
        let mut processes = processes?;
        for process in &mut processes {
            let key = (process.pid, process.started);
            process.cpu =
                rate(previous.get(&key).copied(), process.cpu_ns, elapsed).map(|ns| ns / 1e7);
            self.processes.insert(key, process.cpu_ns);
        }
        let mut users = HashMap::new();
        let rows = select_processes(&processes)
            .into_iter()
            .map(|process| {
                let basename = Path::new(&process.name)
                    .file_name()
                    .and_then(|name| name.to_str());
                let user = platform::uid(process).and_then(|uid| {
                    users
                        .entry(uid)
                        .or_insert_with(|| user_name(uid))
                        .as_deref()
                });
                json!({
                    "pid": process.pid,
                    "name": super::truncate_utf8(basename.unwrap_or("").to_owned(), 128),
                    "user": user, "threads": process.threads, "cpuPercent": process.cpu,
                    "rssBytes": process.rss
                })
            })
            .collect();
        Some(rows)
    }
}

struct Cpu {
    model: Option<String>,
    fields: Value,
}

struct Disk {
    device: String,
    mount: String,
    total: u64,
    used: u64,
    free: u64,
    io: Option<Bytes>,
}

struct Process {
    pid: u32,
    name: String,
    started: u64,
    cpu_ns: u64,
    cpu: Option<f64>,
    threads: Option<u32>,
    rss: Option<u64>,
    #[cfg(target_os = "macos")]
    uid: u32,
}

fn select_processes(processes: &[Process]) -> Vec<&Process> {
    let mut by_cpu: Vec<_> = processes
        .iter()
        .filter(|process| process.cpu.is_some())
        .collect();
    by_cpu.sort_unstable_by(|a, b| {
        b.cpu
            .unwrap()
            .total_cmp(&a.cpu.unwrap())
            .then(a.pid.cmp(&b.pid))
    });
    let mut by_rss: Vec<_> = processes
        .iter()
        .filter(|process| process.rss.is_some())
        .collect();
    by_rss.sort_unstable_by(|a, b| b.rss.cmp(&a.rss).then(a.pid.cmp(&b.pid)));

    let mut seen = HashSet::new();
    // Alternate the ranks so the cap cannot crowd one of the two lists out.
    (0..TOP_PROCESSES)
        .flat_map(|rank| [by_cpu.get(rank), by_rss.get(rank)])
        .flatten()
        .copied()
        .filter(|process| seen.insert(process.pid))
        .take(MAX_PROCESSES)
        .collect()
}

fn rate(previous: Option<u64>, current: u64, elapsed: Option<f64>) -> Option<f64> {
    let elapsed = elapsed.filter(|seconds| *seconds > 0.0)?;
    Some(current.checked_sub(previous?)? as f64 / elapsed)
}

fn byte_rates(
    previous: Option<Bytes>,
    current: Option<Bytes>,
    elapsed: Option<f64>,
) -> (Option<f64>, Option<f64>) {
    let Some((previous, current)) = previous.zip(current) else {
        return (None, None);
    };
    (
        rate(Some(previous.0), current.0, elapsed),
        rate(Some(previous.1), current.1, elapsed),
    )
}

fn memory(
    total: u64,
    available: u64,
    cached: Option<u64>,
    free: Option<u64>,
    swap: Option<Bytes>,
) -> io::Result<Value> {
    if total == 0 || available > total {
        return Err(io::Error::other("host memory totals unavailable"));
    }
    Ok(json!({
        "totalBytes": total, "usedBytes": total - available, "availableBytes": available,
        "cachedBytes": cached, "freeBytes": free,
        "swapTotalBytes": swap.map(|(total, _)| total), "swapUsedBytes": swap.map(|(_, used)| used)
    }))
}

fn load_average() -> Option<[f64; 3]> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let mut load = [0.0; 3];
        // getloadavg writes at most the requested three entries.
        (unsafe { libc::getloadavg(load.as_mut_ptr(), 3) } == 3).then_some(load)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    None
}

#[cfg(unix)]
fn user_name(uid: u32) -> Option<String> {
    use std::ffi::CStr;
    let mut entry = std::mem::MaybeUninit::uninit();
    let mut result = std::ptr::null_mut();
    let mut buffer = [0u8; 16_384];
    // The returned name points into buffer, which lives through the copy.
    unsafe {
        (libc::getpwuid_r(
            uid,
            entry.as_mut_ptr(),
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            &mut result,
        ) == 0
            && !result.is_null()
            && !(*result).pw_name.is_null())
        .then(|| {
            super::truncate_utf8(
                CStr::from_ptr((*result).pw_name)
                    .to_string_lossy()
                    .into_owned(),
                128,
            )
        })
    }
}

#[cfg(not(unix))]
fn user_name(_: u32) -> Option<String> {
    None
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use std::{
        ffi::CString,
        fs,
        os::unix::fs::{FileTypeExt, MetadataExt},
        path::PathBuf,
    };

    const PF_KTHREAD: u64 = 0x0020_0000;

    #[derive(Default)]
    pub struct Sampler {
        cpu_ticks: HashMap<String, Bytes>,
        throttle_counts: HashMap<(u32, &'static str), u64>,
    }

    fn entries(path: impl AsRef<Path>) -> impl Iterator<Item = fs::DirEntry> {
        fs::read_dir(path)
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
    }

    fn number<T: std::str::FromStr>(path: impl AsRef<Path>) -> Option<T> {
        fs::read_to_string(path).ok()?.trim().parse().ok()
    }

    impl Sampler {
        pub fn cpu(&mut self, _: bool) -> Cpu {
            let info = fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
            let mut model = None;
            let mut processor = None;
            let mut clocks: HashMap<u32, f64> = HashMap::new();
            for (key, value) in info.lines().filter_map(|line| line.split_once(':')) {
                let value = value.trim();
                match key.trim() {
                    "processor" => processor = value.parse().ok(),
                    "cpu MHz" => {
                        if let Some((id, mhz)) =
                            processor.zip(value.parse::<f64>().ok().filter(|mhz| *mhz > 0.0))
                        {
                            clocks.insert(id, mhz);
                        }
                    }
                    "model name" | "Hardware" if model.is_none() && !value.is_empty() => {
                        model = Some(value.to_owned());
                    }
                    _ => {}
                }
            }
            let (package_temp, core_temps) = temperatures();
            let previous = std::mem::take(&mut self.cpu_ticks);
            let old_throttle = std::mem::take(&mut self.throttle_counts);
            let mut throttled = None;
            let mut usage = None;
            let mut cores = Vec::new();
            let mut frequencies = Vec::new();
            let stat = fs::read_to_string("/proc/stat").unwrap_or_default();
            for line in stat.lines().take_while(|line| line.starts_with("cpu")) {
                let Some((name, ticks)) = cpu_ticks(line) else {
                    continue;
                };
                self.cpu_ticks.insert(name.to_owned(), ticks);
                let utilization = previous.get(name).and_then(|(total, idle)| {
                    let total = ticks.0.checked_sub(*total)?;
                    let idle = ticks.1.checked_sub(*idle)?;
                    let busy = total.checked_sub(idle)?;
                    (total > 0).then(|| busy as f64 / total as f64)
                });
                if name == "cpu" {
                    usage = utilization;
                    continue;
                }
                let Some(id) = name
                    .strip_prefix("cpu")
                    .and_then(|id| id.parse::<u32>().ok())
                else {
                    continue;
                };
                let base = PathBuf::from(format!("/sys/devices/system/cpu/cpu{id}"));
                let clock = number::<u64>(base.join("cpufreq/scaling_cur_freq"))
                    .filter(|clock| *clock > 0)
                    .map(|khz| khz as f64 / 1000.0)
                    .or_else(|| clocks.get(&id).copied());
                frequencies.extend(clock);
                let temp = number::<u32>(base.join("topology/physical_package_id"))
                    .zip(number::<u32>(base.join("topology/core_id")))
                    .and_then(|key| core_temps.get(&key).copied());
                for counter in ["core_throttle_count", "package_throttle_count"] {
                    if let Some(count) = number::<u64>(base.join("thermal_throttle").join(counter))
                    {
                        let key = (id, counter);
                        self.throttle_counts.insert(key, count);
                        if let Some(increase) = old_throttle
                            .get(&key)
                            .and_then(|old| count.checked_sub(*old))
                        {
                            throttled = Some(throttled.unwrap_or(false) || increase > 0);
                        }
                    }
                }
                cores.push(
                    json!({"id": id, "utilization": utilization, "tempC": temp, "clockMhz": clock}),
                );
            }
            let clock = (!frequencies.is_empty())
                .then(|| frequencies.iter().sum::<f64>() / frequencies.len() as f64);
            Cpu {
                model,
                fields: json!({
                    "utilization": usage, "packageTempC": package_temp, "clockMhz": clock,
                    "throttled": throttled, "cores": cores
                }),
            }
        }

        pub fn memory(&mut self) -> io::Result<Value> {
            let info = fs::read_to_string("/proc/meminfo")?;
            let fields: HashMap<_, _> = info
                .lines()
                .filter_map(|line| {
                    let (key, value) = line.split_once(':')?;
                    Some((
                        key,
                        value
                            .split_whitespace()
                            .next()?
                            .parse::<u64>()
                            .ok()?
                            .checked_mul(1024)?,
                    ))
                })
                .collect();
            let get = |key| fields.get(key).copied();
            let swap = get("SwapTotal")
                .zip(get("SwapFree"))
                .and_then(|(total, free)| Some((total, total.checked_sub(free)?)));
            let available = get("MemAvailable")
                .ok_or_else(|| io::Error::other("host available memory unavailable"))?;
            let cached = get("Cached").map(|cache| cache + get("SReclaimable").unwrap_or(0));
            memory(
                get("MemTotal").unwrap_or(0),
                available,
                cached,
                get("MemFree"),
                swap,
            )
        }

        pub fn disks(&mut self) -> Vec<Disk> {
            let mounts = fs::read("/proc/self/mountinfo").unwrap_or_default();
            let mounts = String::from_utf8_lossy(&mounts);
            let mut mounts: Vec<_> = mounts
                .lines()
                .filter_map(|line| {
                    let (mount, fs) = line.split_once(" - ")?;
                    let mut fields = mount.split_ascii_whitespace();
                    let dev = fields.nth(2)?;
                    let path = unescape_mount(fields.nth(1)?);
                    (!Path::new(&path).starts_with("/boot")).then_some((path, dev, fs))
                })
                .collect();
            mounts.sort_unstable_by(|a, b| a.0.len().cmp(&b.0.len()).then(a.0.cmp(&b.0)));
            let mut seen = HashSet::new();
            mounts
                .into_iter()
                .filter_map(|(mount, dev, fs)| {
                    let dev = fs::canonicalize(format!("/sys/dev/block/{dev}"))
                        .ok()
                        .or_else(|| {
                            // Filesystems such as btrfs report an anonymous mount device.
                            let source = unescape_mount(fs.split_whitespace().nth(1)?);
                            if !source.starts_with("/dev/") {
                                return None;
                            }
                            let metadata = fs::metadata(source).ok()?;
                            if !metadata.file_type().is_block_device() {
                                return None;
                            }
                            let id = metadata.rdev();
                            fs::canonicalize(format!(
                                "/sys/dev/block/{}:{}",
                                libc::major(id),
                                libc::minor(id)
                            ))
                            .ok()
                        })?;
                    if seen.contains(&dev) || !physical(&dev, Path::new("/sys/devices/virtual")) {
                        return None;
                    }
                    let device = dev.file_name()?.to_str()?.to_owned();
                    let path = CString::new(mount.as_bytes()).ok()?;
                    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
                    // statvfs initializes the output on success.
                    if unsafe { libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
                        return None;
                    }
                    let stat = unsafe { stat.assume_init() };
                    seen.insert(dev.clone());
                    let bytes = |blocks: libc::fsblkcnt_t| {
                        (blocks as u64).saturating_mul(stat.f_frsize as u64)
                    };
                    let io = fs::read_to_string(dev.join("stat")).ok().and_then(|stat| {
                        let mut fields = stat.split_whitespace();
                        let read = fields.nth(2)?.parse::<u64>().ok()?.checked_mul(512)?;
                        let write = fields.nth(3)?.parse::<u64>().ok()?.checked_mul(512)?;
                        Some((read, write))
                    });
                    Some(Disk {
                        device,
                        mount,
                        total: bytes(stat.f_blocks),
                        used: bytes(stat.f_blocks.saturating_sub(stat.f_bfree)),
                        free: bytes(stat.f_bavail),
                        io,
                    })
                })
                .take(16)
                .collect()
        }
    }

    fn cpu_ticks(line: &str) -> Option<(&str, Bytes)> {
        let mut fields = line.split_whitespace();
        let name = fields.next()?;
        // guest and guest_nice are already included in user and nice.
        let ticks = fields
            .take(8)
            .map(str::parse::<u64>)
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        let idle = ticks.get(3)? + ticks.get(4).copied().unwrap_or(0);
        Some((name, (ticks.iter().sum(), idle)))
    }

    fn temperatures() -> (Option<f64>, HashMap<(u32, u32), f64>) {
        let mut package_temp: Option<f64> = None;
        let mut cores = HashMap::new();
        for chip in entries("/sys/class/hwmon") {
            let path = chip.path();
            let driver = fs::read_to_string(path.join("name")).unwrap_or_default();
            let mut package = None;
            let mut core_temps = Vec::new();
            let mut tdie = None;
            let mut tctl = None;
            for sensor in entries(&path) {
                let name = sensor.file_name();
                let Some(sensor_name) = name.to_str().and_then(|name| name.strip_suffix("_label"))
                else {
                    continue;
                };
                let label = fs::read_to_string(sensor.path()).unwrap_or_default();
                let label = label.trim();
                let package_id = label
                    .strip_prefix("Package id ")
                    .or_else(|| label.strip_prefix("Physical id "))
                    .and_then(|id| id.parse::<u32>().ok());
                if let Some(id) = package_id {
                    package = Some(id);
                }
                let Some(temp) = number::<i64>(path.join(format!("{sensor_name}_input")))
                    .map(|mc| mc as f64 / 1000.0)
                else {
                    continue;
                };
                if package_id.is_some() {
                    package_temp = Some(package_temp.map_or(temp, |old| old.max(temp)));
                } else if let Some(id) = label
                    .strip_prefix("Core ")
                    .and_then(|id| id.parse::<u32>().ok())
                {
                    core_temps.push((id, temp));
                } else if label == "Tdie" {
                    tdie = Some(temp);
                } else if label == "Tctl" {
                    tctl = Some(temp);
                }
            }
            if let Some(package) = package {
                cores.extend(
                    core_temps
                        .into_iter()
                        .map(|(id, temp)| ((package, id), temp)),
                );
            }
            if let Some(temp) = tdie.or(tctl).or_else(|| {
                if driver.trim() != "k10temp" {
                    return None;
                }
                number::<i64>(path.join("temp1_input")).map(|mc| mc as f64 / 1000.0)
            }) {
                package_temp = Some(package_temp.map_or(temp, |old| old.max(temp)));
            }
        }
        (package_temp, cores)
    }

    fn unescape_mount(path: &str) -> String {
        path.replace("\\040", " ")
            .replace("\\011", "\t")
            .replace("\\012", "\n")
            .replace("\\134", "\\")
    }

    pub(super) fn physical(device: &Path, virtual_devices: &Path) -> bool {
        if device.join("partition").is_file() {
            return device
                .parent()
                .is_some_and(|parent| physical(parent, virtual_devices));
        }
        !device.starts_with(virtual_devices)
            || device.starts_with(virtual_devices.join("nvme-subsystem"))
            || entries(device.join("slaves")).any(|slave| {
                fs::canonicalize(slave.path()).is_ok_and(|path| physical(&path, virtual_devices))
            })
    }

    pub fn default_interface() -> Option<String> {
        fs::read_to_string("/proc/net/route")
            .ok()
            .and_then(|table| {
                table
                    .lines()
                    .skip(1)
                    .filter_map(|row| {
                        let cols: Vec<_> = row.split_whitespace().collect();
                        if cols.get(1)? != &"00000000"
                            || cols.get(7)? != &"00000000"
                            || u32::from_str_radix(cols[3], 16).ok()? & 0x201 != 1
                        {
                            return None;
                        }
                        Some((cols[6].parse::<u32>().ok()?, cols[0].to_owned()))
                    })
                    .min()
                    .map(|(_, name)| name)
            })
            .or_else(|| {
                fs::read_to_string("/proc/net/ipv6_route")
                    .ok()?
                    .lines()
                    .filter_map(|row| {
                        let cols: Vec<_> = row.split_whitespace().collect();
                        if cols.get(1)? != &"00"
                            || cols.get(3)? != &"00"
                            || u32::from_str_radix(cols.get(8)?, 16).ok()? & 0x201 != 1
                        {
                            return None;
                        }
                        Some((
                            u32::from_str_radix(cols[5], 16).ok()?,
                            cols.get(9)?.to_string(),
                        ))
                    })
                    .min()
                    .map(|(_, name)| name)
            })
    }

    pub fn pressure() -> Value {
        fn averages(file: &str, second_row: &str, second_field: &str) -> Option<(f64, f64)> {
            let text = fs::read_to_string(format!("/proc/pressure/{file}")).ok()?;
            let find = |row: &str, field: &str| {
                let values = text
                    .lines()
                    .filter_map(|line| line.split_once(' '))
                    .find(|(kind, _)| *kind == row)?
                    .1;
                values
                    .split_whitespace()
                    .find_map(|part| part.strip_prefix(field)?.parse::<f64>().ok())
            };
            Some((find("some", "avg10=")?, find(second_row, second_field)?))
        }
        json!({
            "cpu": averages("cpu", "some", "avg60=").map(|(a, b)| json!({"someAvg10": a, "someAvg60": b})),
            "memory": averages("memory", "full", "avg10=").map(|(a, b)| json!({"someAvg10": a, "fullAvg10": b})),
            "io": averages("io", "full", "avg10=").map(|(a, b)| json!({"someAvg10": a, "fullAvg10": b})),
            "darwinMemoryLevel": null
        })
    }

    pub fn processes() -> Option<Vec<Process>> {
        processes_at(Path::new("/proc"))
    }

    pub(super) fn processes_at(proc_dir: &Path) -> Option<Vec<Process>> {
        // sysconf exposes the conversion factors for the kernel's stat counters.
        let ticks = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).unwrap_or(0);
        let pages = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).unwrap_or(0);
        if ticks == 0 || pages == 0 {
            return None;
        }
        let mut rows = Vec::new();
        for entry in fs::read_dir(proc_dir).ok()? {
            let entry = entry.ok()?;
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse().ok())
            else {
                continue;
            };
            if let Ok(stat) = fs::read(entry.path().join("stat")) {
                rows.extend(process_stat(
                    pid,
                    &String::from_utf8_lossy(&stat),
                    ticks,
                    pages,
                ));
            }
        }
        Some(rows)
    }

    pub(super) fn process_stat(pid: u32, stat: &str, ticks: u64, pages: u64) -> Option<Process> {
        let (_, stat) = stat.split_once('(')?;
        let (name, fields) = stat.rsplit_once(')')?;
        let mut fields = fields.split_whitespace();
        if fields.nth(6)?.parse::<u64>().ok()? & PF_KTHREAD != 0 {
            return None;
        }
        let user_time = fields.nth(4)?.parse::<u64>().ok()?;
        let system_time = fields.next()?.parse::<u64>().ok()?;
        let threads = fields.nth(4)?.parse().ok();
        let started = fields.nth(1)?.parse().ok()?;
        let rss = fields
            .nth(1)?
            .parse::<u64>()
            .ok()
            .and_then(|rss| rss.checked_mul(pages));
        Some(Process {
            pid,
            name: name.to_owned(),
            started,
            cpu_ns: ((u128::from(user_time) + u128::from(system_time)) * 1_000_000_000
                / u128::from(ticks))
            .min(u128::from(u64::MAX)) as u64,
            cpu: None,
            threads,
            rss,
        })
    }

    pub fn uid(process: &Process) -> Option<u32> {
        let status = fs::read(format!("/proc/{}/status", process.pid)).ok()?;
        String::from_utf8_lossy(&status).lines().find_map(|line| {
            line.strip_prefix("Uid:")?
                .split_whitespace()
                .nth(1)?
                .parse()
                .ok()
        })
    }
}

#[cfg(not(target_os = "linux"))]
mod platform {
    use super::*;

    #[derive(Default)]
    pub struct Sampler {
        system: System,
        #[cfg(target_os = "macos")]
        sensors: sysinfo::Components,
        #[cfg(target_os = "macos")]
        disks: sysinfo::Disks,
    }

    impl Sampler {
        pub fn cpu(&mut self, has_baseline: bool) -> Cpu {
            self.system.refresh_cpu_usage();
            let utilization =
                |usage: f32| has_baseline.then(|| f64::from(usage).clamp(0.0, 100.0) / 100.0);
            let cores: Vec<_> = self.system.cpus().iter().enumerate().map(|(id, cpu)| {
                json!({"id": id, "utilization": utilization(cpu.cpu_usage()), "tempC": null, "clockMhz": null})
            }).collect();
            #[cfg(target_os = "macos")]
            let package_temp = {
                self.sensors.refresh(true);
                self.sensors
                    .iter()
                    .filter(|sensor| {
                        let label = sensor.label();
                        label == "PECI CPU"
                            || label.starts_with("pACC")
                            || label.starts_with("eACC")
                    })
                    .filter_map(sysinfo::Component::temperature)
                    .reduce(f32::max)
            };
            #[cfg(not(target_os = "macos"))]
            let package_temp: Option<f32> = None;
            Cpu {
                model: self
                    .system
                    .cpus()
                    .first()
                    .map(|cpu| cpu.brand())
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned),
                fields: json!({
                    "utilization": (!cores.is_empty()).then(|| utilization(self.system.global_cpu_usage())).flatten(),
                    "packageTempC": package_temp, "clockMhz": null, "throttled": null, "cores": cores
                }),
            }
        }

        pub fn memory(&mut self) -> io::Result<Value> {
            self.system.refresh_memory();
            #[cfg(target_os = "macos")]
            return darwin::memory(self.system.total_memory());
            #[cfg(not(target_os = "macos"))]
            memory(
                self.system.total_memory(),
                self.system.available_memory(),
                None,
                Some(self.system.free_memory()),
                Some((self.system.total_swap(), self.system.used_swap())),
            )
        }

        pub fn disks(&mut self) -> Vec<Disk> {
            #[cfg(target_os = "macos")]
            return darwin::disks(&mut self.disks);
            #[cfg(not(target_os = "macos"))]
            Vec::new()
        }
    }

    pub fn pressure() -> Value {
        json!({"cpu": null, "memory": null, "io": null, "darwinMemoryLevel": crate::memory_pressure_level()})
    }

    #[cfg(target_os = "macos")]
    pub use darwin::{default_interface, processes, uid};

    #[cfg(not(target_os = "macos"))]
    pub fn default_interface() -> Option<String> {
        None
    }
    #[cfg(not(target_os = "macos"))]
    pub fn processes() -> Option<Vec<Process>> {
        None
    }
    #[cfg(not(target_os = "macos"))]
    pub fn uid(_: &Process) -> Option<u32> {
        None
    }

    #[cfg(target_os = "macos")]
    mod darwin {
        use super::*;
        use std::{ffi::CStr, mem::MaybeUninit, ptr};

        #[allow(deprecated)]
        pub(super) fn memory(total: u64) -> io::Result<Value> {
            let mut vm = MaybeUninit::<libc::vm_statistics64>::uninit();
            let mut count = libc::HOST_VM_INFO64_COUNT;
            // Both kernel calls write only into their respective output buffers.
            unsafe extern "C" {
                fn mach_port_deallocate(
                    task: libc::mach_port_t,
                    name: libc::mach_port_t,
                ) -> libc::kern_return_t;
            }
            let (vm, swap, page) = unsafe {
                let port = libc::mach_host_self();
                let status = libc::host_statistics64(
                    port,
                    libc::HOST_VM_INFO64,
                    vm.as_mut_ptr().cast(),
                    &mut count,
                );
                mach_port_deallocate(libc::mach_task_self(), port);
                if status != libc::KERN_SUCCESS || count < libc::HOST_VM_INFO64_COUNT {
                    return Err(io::Error::other("host available memory unavailable"));
                }
                let mut swap = MaybeUninit::<libc::xsw_usage>::uninit();
                let mut size = size_of::<libc::xsw_usage>();
                let ok = libc::sysctlbyname(
                    c"vm.swapusage".as_ptr(),
                    swap.as_mut_ptr().cast(),
                    &mut size,
                    ptr::null_mut(),
                    0,
                ) == 0
                    && size == size_of::<libc::xsw_usage>();
                (
                    vm.assume_init(),
                    ok.then(|| swap.assume_init()),
                    libc::sysconf(libc::_SC_PAGESIZE),
                )
            };
            let page = u64::try_from(page).map_err(io::Error::other)?;
            // XNU counts speculative pages in free_count.
            let free = u64::from(vm.free_count);
            let available = ((free + u64::from(vm.inactive_count)) * page).min(total);
            super::super::memory(
                total,
                available,
                Some(u64::from(vm.external_page_count) * page),
                Some(free * page),
                swap.map(|swap| (swap.xsu_total, swap.xsu_used)),
            )
        }

        pub(super) fn disks(disks: &mut sysinfo::Disks) -> Vec<Disk> {
            disks.refresh_specifics(
                true,
                sysinfo::DiskRefreshKind::nothing()
                    .with_kind()
                    .with_io_usage(),
            );
            let mut raw = ptr::null_mut();
            // getmntinfo owns the storage until the next call. Copy out the selected data here.
            let count = unsafe { libc::getmntinfo(&mut raw, libc::MNT_NOWAIT) };
            if count <= 0 || raw.is_null() {
                return Vec::new();
            }
            let mounts = unsafe { std::slice::from_raw_parts(raw, count as usize) };
            let mut seen = HashSet::new();
            let mut mounts: Vec<_> = mounts
                .iter()
                .filter_map(|stat| {
                    let mount = c_name(&stat.f_mntonname);
                    let device = c_name(&stat.f_mntfromname)
                        .strip_prefix("/dev/disk")?
                        .to_owned();
                    let hidden = matches!(
                        mount.strip_prefix("/System/Volumes/"),
                        Some("VM" | "Preboot" | "Update" | "xarts" | "iSCPreboot")
                    );
                    (!hidden && stat.f_flags & (libc::MNT_LOCAL as u32) != 0)
                        .then_some((mount, device, stat))
                })
                .collect();
            mounts.sort_unstable_by(|a, b| a.0.len().cmp(&b.0.len()).then(a.0.cmp(&b.0)));
            mounts
                .into_iter()
                .filter_map(|(mount, id, stat)| {
                    let disk = disks
                        .iter()
                        .find(|disk| disk.mount_point() == Path::new(&mount));
                    let verified = disk.is_some_and(|disk| {
                        matches!(disk.kind(), sysinfo::DiskKind::HDD | sysinfo::DiskKind::SSD)
                    });
                    if mount != "/" && !verified {
                        return None;
                    }
                    let key = if c_name(&stat.f_fstypename) == "apfs" {
                        id.split('s').next()?
                    } else {
                        &id
                    };
                    if !seen.insert(key.to_owned()) {
                        return None;
                    }
                    let bytes = |blocks: u64| blocks.saturating_mul(u64::from(stat.f_bsize));
                    let io = disk
                        .map(sysinfo::Disk::usage)
                        .filter(|usage| {
                            usage.total_read_bytes != 0 || usage.total_written_bytes != 0
                        })
                        .map(|usage| (usage.total_read_bytes, usage.total_written_bytes));
                    Some(Disk {
                        mount,
                        device: format!("disk{id}"),
                        total: bytes(stat.f_blocks),
                        used: bytes(stat.f_blocks.saturating_sub(stat.f_bfree)),
                        free: bytes(stat.f_bavail),
                        io,
                    })
                })
                .take(16)
                .collect()
        }

        pub fn default_interface() -> Option<String> {
            [libc::AF_INET, libc::AF_INET6]
                .into_iter()
                .find_map(|family| {
                    let mut mib = [
                        libc::CTL_NET,
                        libc::PF_ROUTE,
                        0,
                        family,
                        libc::NET_RT_DUMP,
                        0,
                    ];
                    let mut size = 0;
                    // A null new value makes both calls read-only.
                    let mut query = |out, size| unsafe {
                        libc::sysctl(mib.as_mut_ptr(), 6, out, size, ptr::null_mut(), 0)
                    };
                    if query(ptr::null_mut(), &mut size) != 0 {
                        return None;
                    }
                    let mut routes = vec![0u8; size];
                    if query(routes.as_mut_ptr().cast(), &mut size) != 0 {
                        return None;
                    }
                    let mut routes = routes.get(..size)?;
                    while routes.len() >= size_of::<libc::rt_msghdr>() {
                        // Route messages are variable-sized and the byte buffer may be unaligned.
                        let header =
                            unsafe { routes.as_ptr().cast::<libc::rt_msghdr>().read_unaligned() };
                        let length = usize::from(header.rtm_msglen);
                        let addresses = routes.get(size_of::<libc::rt_msghdr>()..length)?;
                        routes = routes.get(length..)?;
                        let excluded = libc::RTF_HOST
                            | libc::RTF_REJECT
                            | libc::RTF_BLACKHOLE
                            | libc::RTF_IFSCOPE;
                        if header.rtm_version as i32 != libc::RTM_VERSION
                            || header.rtm_flags & (libc::RTF_UP | excluded) != libc::RTF_UP
                            || !is_default(addresses, header.rtm_addrs, family)
                        {
                            continue;
                        }
                        let mut name = [0; libc::IF_NAMESIZE];
                        if !unsafe {
                            libc::if_indextoname(u32::from(header.rtm_index), name.as_mut_ptr())
                        }
                        .is_null()
                        {
                            return Some(c_name(&name));
                        }
                    }
                    None
                })
        }

        fn is_default(mut addresses: &[u8], mask: i32, family: i32) -> bool {
            if mask & (libc::RTA_DST | libc::RTA_NETMASK) != (libc::RTA_DST | libc::RTA_NETMASK) {
                return false;
            }
            let address_range = if family == libc::AF_INET { 4..8 } else { 8..24 };
            for flag in [libc::RTA_DST, libc::RTA_GATEWAY, libc::RTA_NETMASK] {
                if mask & flag == 0 {
                    continue;
                }
                let Some(&length) = addresses.first() else {
                    return false;
                };
                let length = usize::from(length);
                let Some(address) = addresses.get(..length) else {
                    return false;
                };
                if flag == libc::RTA_DST
                    && (address.get(1) != Some(&(family as u8))
                        || !address
                            .get(address_range.clone())
                            .is_some_and(|bytes| bytes.iter().all(|b| *b == 0)))
                {
                    return false;
                }
                if flag == libc::RTA_NETMASK {
                    return address.iter().skip(2).all(|byte| *byte == 0);
                }
                // Darwin routing sockaddrs are padded to a 4-byte boundary.
                let Some(rest) = addresses.get(length.next_multiple_of(4).max(4)..) else {
                    return false;
                };
                addresses = rest;
            }
            false
        }

        fn c_name(data: &[libc::c_char]) -> String {
            let bytes =
                unsafe { std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), data.len()) };
            CStr::from_bytes_until_nul(bytes)
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|_| String::from_utf8_lossy(bytes).into_owned())
        }

        #[allow(deprecated)]
        pub fn processes() -> Option<Vec<Process>> {
            let mut timebase = MaybeUninit::<libc::mach_timebase_info>::uninit();
            if unsafe { libc::mach_timebase_info(timebase.as_mut_ptr()) } != libc::KERN_SUCCESS {
                return None;
            }
            let timebase = unsafe { timebase.assume_init() };
            if timebase.denom == 0 {
                return None;
            }
            let count = unsafe { libc::proc_listallpids(ptr::null_mut(), 0) };
            if count <= 0 {
                return None;
            }
            let mut pids = vec![0i32; count as usize + 64];
            let count = unsafe {
                libc::proc_listallpids(
                    pids.as_mut_ptr().cast(),
                    size_of_val(pids.as_slice()) as i32,
                )
            };
            if count <= 0 {
                return None;
            }
            pids.truncate(count as usize);
            let rows = pids
                .into_iter()
                .filter(|pid| *pid > 0)
                .filter_map(|pid| {
                    // TASKALLINFO contains BSD metadata and task counters only.
                    let mut info = MaybeUninit::<libc::proc_taskallinfo>::uninit();
                    let size = size_of::<libc::proc_taskallinfo>() as i32;
                    if unsafe {
                        libc::proc_pidinfo(
                            pid,
                            libc::PROC_PIDTASKALLINFO,
                            0,
                            info.as_mut_ptr().cast(),
                            size,
                        )
                    } != size
                    {
                        return None;
                    }
                    let libc::proc_taskallinfo {
                        pbsd: bsd,
                        ptinfo: task,
                    } = unsafe { info.assume_init() };
                    let name = if bsd.pbi_name[0] == 0 {
                        c_name(&bsd.pbi_comm)
                    } else {
                        c_name(&bsd.pbi_name)
                    };
                    let ticks = u128::from(task.pti_total_user) + u128::from(task.pti_total_system);
                    Some(Process {
                        pid: bsd.pbi_pid,
                        name,
                        started: bsd.pbi_start_tvsec * 1_000_000 + bsd.pbi_start_tvusec,
                        cpu_ns: (ticks * u128::from(timebase.numer) / u128::from(timebase.denom))
                            as u64,
                        cpu: None,
                        threads: u32::try_from(task.pti_threadnum).ok(),
                        rss: Some(task.pti_resident_size),
                        uid: bsd.pbi_uid,
                    })
                })
                .collect();
            Some(rows)
        }

        pub fn uid(process: &Process) -> Option<u32> {
            Some(process.uid)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(args: &[&str]) -> io::Result<Options> {
        Options::parse(args.iter().map(OsString::from))
    }

    #[test]
    fn parses_only_the_host_stream_options() {
        assert_eq!(options(&[]).unwrap().interval_ms, 2000);
        assert_eq!(
            options(&[
                "--interval-ms",
                "1000",
                "--summary",
                "--interface",
                "test0",
                "--once"
            ])
            .unwrap(),
            Options {
                interval_ms: 1000,
                summary: true,
                interface: Some("test0".into()),
                once: true
            }
        );
        assert!(options(&["--interval-ms", "60000"]).is_ok());
        for invalid in [
            &["--interval-ms"][..],
            &["--interval-ms", "999"],
            &["--interval-ms", "60001"],
            &["--interval-ms", "none"],
            &["--interface", ""],
            &["--interface", "--once"],
            &["--other"],
        ] {
            assert!(options(invalid).is_err());
        }
    }

    #[test]
    fn bounds_lines_after_json_escaping() {
        let text = "\0".repeat(1024);
        let line = encode(json!({
            "type": "sample", "version": 1, "processes": null,
            "disks": vec![json!({ "mount": text }); 16],
            "cpu": {"cores": []}
        }));
        assert!(line.len() <= MAX_LINE_BYTES);
        assert_eq!(line.last(), Some(&b'\n'));
        let decoded: Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(decoded["version"], 1);
        assert!(decoded["processes"].is_null());
        assert!(!decoded["disks"].as_array().unwrap().is_empty());
    }

    #[test]
    fn keeps_disks_when_trimming_oversized_frames() {
        let core = json!({ "padding": "x".repeat(MAX_LINE_BYTES / 2) });
        let disks = json!([{ "mount": "/" }]);
        let line = encode(json!({
            "processes": [{"pid": 1}],
            "disks": disks,
            "cpu": { "cores": [core, core] }
        }));
        let decoded: Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(decoded["processes"], json!([]));
        assert_eq!(decoded["cpu"]["cores"], json!([core]));
        assert_eq!(decoded["disks"], disks);
    }

    #[cfg(target_os = "linux")]
    struct TestDir(std::path::PathBuf);

    #[cfg(target_os = "linux")]
    impl TestDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "t3-monitor-{label}-{}-{}",
                std::process::id(),
                crate::unix_time_ms()
            ));
            std::fs::create_dir(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }
    }

    #[cfg(target_os = "linux")]
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn identifies_physical_backing_for_virtual_block_devices() {
        use std::{fs, os::unix::fs::symlink};
        let root = TestDir::new("sysfs");
        let virtual_devices = root.0.join("devices/virtual");
        let plain = root.0.join("devices/pci/block/nvme0n1");
        let md = virtual_devices.join("block/md0");
        let md_partition = md.join("md0p2");
        let multipath = virtual_devices.join("nvme-subsystem/nvme-subsys0/nvme1n1");
        let multipath_partition = multipath.join("nvme1n1p1");
        let lvm = virtual_devices.join("block/dm-0");
        let loop_device = virtual_devices.join("block/loop0");
        let zram = virtual_devices.join("block/zram0");
        let ram = virtual_devices.join("block/ram0");
        for path in [
            plain.clone(),
            md.join("slaves"),
            md_partition.clone(),
            multipath_partition.clone(),
            lvm.join("slaves"),
            loop_device.clone(),
            zram.clone(),
            ram.clone(),
        ] {
            fs::create_dir_all(path).unwrap();
        }
        symlink(&plain, md.join("slaves/nvme0n1")).unwrap();
        symlink(&multipath_partition, lvm.join("slaves/nvme1n1p1")).unwrap();
        for path in [&md_partition, &multipath_partition] {
            fs::write(path.join("partition"), "1\n").unwrap();
        }
        for path in [md, md_partition, multipath, multipath_partition, lvm] {
            assert!(platform::physical(&path, &virtual_devices), "{path:?}");
        }
        for path in [loop_device, zram, ram] {
            assert!(!platform::physical(&path, &virtual_devices), "{path:?}");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn distinguishes_unavailable_and_empty_process_lists() {
        let root = TestDir::new("proc");
        let mut sampler = Sampler::default();
        let unavailable = sampler.processes(platform::processes_at(&root.0.join("missing")), None);
        let empty = sampler.processes(platform::processes_at(&root.0), None);
        assert_eq!(json!(unavailable), Value::Null);
        assert_eq!(json!(empty), json!([]));
    }

    #[test]
    fn keeps_a_bounded_union_of_cpu_and_memory_leaders() {
        let mut processes: Vec<_> = (0..80)
            .map(|pid| Process {
                pid,
                name: "sample".into(),
                started: 0,
                cpu_ns: 0,
                cpu: Some(f64::from(pid)),
                threads: None,
                rss: Some(u64::from(80 - pid)),
                #[cfg(target_os = "macos")]
                uid: 0,
            })
            .collect();
        let selected = select_processes(&processes);
        assert_eq!(selected.len(), 60);
        let ids: HashSet<_> = selected.iter().map(|process| process.pid).collect();
        assert_eq!(ids, (0..30).chain(50..80).collect());

        for process in &mut processes {
            process.cpu = None;
        }
        assert_eq!(
            select_processes(&processes)
                .iter()
                .map(|process| process.pid)
                .collect::<Vec<_>>(),
            (0..40).collect::<Vec<_>>()
        );
        for process in &mut processes {
            process.cpu = Some(f64::from(80 - process.pid));
        }
        assert_eq!(select_processes(&processes).len(), 40);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn parses_process_metadata_and_excludes_kernel_threads() {
        let stat = "42 (name) spaces) S 1 42 42 0 -1 0 10 0 2 0 70 30 0 0 20 5 7 0 99 16384 3";
        let process = platform::process_stat(42, stat, 100, 4096).unwrap();
        assert_eq!(process.name, "name) spaces");
        assert_eq!(process.cpu_ns, 1_000_000_000);
        assert_eq!(process.started, 99);
        assert_eq!(process.threads, Some(7));
        assert_eq!(process.rss, Some(12_288));
        let kernel = stat.replace("-1 0 10", "-1 2097152 10");
        assert!(platform::process_stat(42, &kernel, 100, 4096).is_none());
    }

    #[test]
    fn counter_deltas_require_a_baseline_and_handle_resets() {
        assert!(rate(None, 5, Some(1.0)).is_none());
        assert!(rate(Some(10), 5, Some(1.0)).is_none());
        assert_eq!(rate(Some(5), 10, Some(2.0)), Some(2.5));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn first_sample_uses_null_for_rates_and_summary_processes() {
        let now = Instant::now();
        let frame = Sampler::default()
            .sample(&options(&[]).unwrap(), now)
            .unwrap();
        assert!(frame["cpu"]["utilization"].is_null());
        assert!(frame["cpu"]["throttled"].is_null());
        for core in frame["cpu"]["cores"].as_array().unwrap() {
            assert!(core["utilization"].is_null());
        }
        for disk in frame["disks"].as_array().unwrap() {
            assert!(disk["readBytesPerSec"].is_null() && disk["writeBytesPerSec"].is_null());
        }
        assert!(frame["network"]["rxBytesPerSec"].is_null());
        assert!(frame["network"]["txBytesPerSec"].is_null());
        let processes = frame["processes"].as_array().unwrap();
        assert!(!processes.is_empty());
        for process in processes {
            assert!(process["cpuPercent"].is_null());
            assert_eq!(process.as_object().unwrap().len(), 6);
            assert!(process.get("cmd").is_none() && process.get("args").is_none());
        }
        let summary = Sampler::default()
            .sample(
                &options(&["--summary", "--interface", "missing_test0"]).unwrap(),
                now,
            )
            .unwrap();
        assert!(summary["processes"].is_null() && summary["network"].is_null());
    }
}
