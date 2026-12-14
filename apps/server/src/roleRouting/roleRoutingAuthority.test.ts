import { expect, it } from "@effect/vitest";
import { createRoleRoutingWriter } from "./roleRoutingAuthority.ts";

const verify = `
import fcntl, hashlib, hmac, json, os, stat, sys, tempfile

def check(fd):
    info = os.fstat(fd)
    return (stat.S_ISFIFO(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 0
            and fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY)

fd = int(sys.argv[sys.argv.index("--authority-fd") + 1])
if sys.argv[1] == "plain-pipe":
    fd, plain_write = os.pipe()
elif sys.argv[1] == "linked-fifo":
    directory = tempfile.TemporaryDirectory()
    fifo = os.path.join(directory.name, "authority")
    os.mkfifo(fifo, 0o600)
    fd = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
if not check(fd):
    print(json.dumps({"error": "caller_unauthorized"}))
    sys.exit(4)
if sys.platform == "linux":
    assert not os.path.exists(os.path.dirname(os.readlink(f"/proc/self/fd/{fd}")))
key = os.read(fd, 33)
assert len(key) == 32 and os.read(fd, 1) == b""
frame = json.load(sys.stdin)
authority = frame["guiAuthority"]
mac = authority.pop("mac")
canonical = lambda value: json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
assert hmac.compare_digest(mac, hmac.digest(key, canonical(authority), "sha256").hex())
assert authority["operation"] == "preset"
assert authority["scope"] == frame["scope"]
assert authority["expect"] == frame["expectRevision"]
assert authority["payload_sha256"] == hashlib.sha256(canonical({"preset": frame["preset"]})).hexdigest()
print(json.dumps({"revision": frame["expectRevision"] + 1, "mode": stat.S_IMODE(os.fstat(fd).st_mode)}))
`;

const input = {
  operation: "preset",
  scope: "general",
  expect: 6,
  payload: { preset: "current" },
  args: [],
  stdin: { scope: "general", expectRevision: 6, reason: "Fixture", preset: "current" },
} as const;
const owner = { sessionId: "owner-session", transportClass: "direct_local" } as const;

it("signs a verified operation and hands the router an unlinked read-only private FIFO", async () => {
  const writer = createRoleRoutingWriter("python3", ["-c", verify, "positive"]);
  const output = await writer(input, owner, AbortSignal.timeout(10_000), 1_790_000_000_000);
  expect(output).toEqual({ exitCode: 0, stdout: { revision: 7, mode: 0o600 } });
});

it.each(["plain-pipe", "linked-fifo"])("rejects a %s in the fake router", async (fixture) => {
  const writer = createRoleRoutingWriter("python3", ["-c", verify, fixture]);
  const output = await writer(input, owner, AbortSignal.timeout(10_000), 1_790_000_000_000);
  expect(output).toEqual({ exitCode: 4, stdout: { error: "caller_unauthorized" } });
});
