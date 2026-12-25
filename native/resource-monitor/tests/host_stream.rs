use std::{
    io::{self, Read},
    process::{Child, Command, Stdio},
    sync::mpsc,
    time::Duration,
};

struct Monitor(Child);

impl Monitor {
    fn start(args: &[&str]) -> Self {
        Self(
            Command::new(env!("CARGO_BIN_EXE_t3-resource-monitor"))
                .args(args)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        )
    }
}

impl Drop for Monitor {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

fn read_with_deadline<T: Send + 'static>(
    wait: Duration,
    read: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> T {
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = send.send(read());
    });
    receive
        .recv_timeout(wait)
        .expect("monitor timed out")
        .unwrap()
}

#[cfg(target_os = "linux")]
#[test]
fn exits_within_one_interval_when_stdout_closes() {
    use std::io::{BufRead, BufReader};

    let mut monitor = Monitor::start(&["--host-stream", "--summary", "--interval-ms", "2000"]);
    let stdout = monitor.0.stdout.take().unwrap();
    let line = read_with_deadline(Duration::from_secs(10), move || {
        let mut line = String::new();
        BufReader::new(stdout).read_line(&mut line)?;
        Ok(line)
    });
    let sample: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(sample["type"], "sample");

    let mut stderr = monitor.0.stderr.take().unwrap();
    let errors = read_with_deadline(Duration::from_secs(2), move || {
        let mut errors = String::new();
        stderr.read_to_string(&mut errors)?;
        Ok(errors)
    });
    assert!(monitor.0.wait().unwrap().success());
    assert!(errors.is_empty());
}

#[test]
fn default_mode_keeps_legacy_hello_and_eof() {
    for args in [&[][..], &["--summary"][..]] {
        let mut monitor = Monitor::start(args);
        let mut stdout = monitor.0.stdout.take().unwrap();
        let output = read_with_deadline(Duration::from_secs(5), move || {
            let mut output = String::new();
            stdout.read_to_string(&mut output)?;
            Ok(output)
        });
        let macos = cfg!(target_os = "macos");
        let expected = format!(
            concat!(
                r#"{{"version":3,"type":"hello","sidecarVersion":"{}","sidecarPid":{},"platform":"{}","arch":"{}","capabilities":{{"#,
                r#""cumulativeCpuTime":true,"currentCpuPercent":true,"residentMemory":true,"virtualMemory":true,"ioBytes":true,"#,
                r#""processStartTime":true,"processTree":true,"processIdentities":{},"processFootprints":{}}}}}"#,
                "\n"
            ),
            env!("CARGO_PKG_VERSION"),
            monitor.0.id(),
            std::env::consts::OS,
            std::env::consts::ARCH,
            macos,
            macos,
        );
        assert!(monitor.0.wait().unwrap().success());
        assert_eq!(output, expected);
    }
}
