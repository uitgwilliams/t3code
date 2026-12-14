// oxlint-disable effecttsgo/node-builtin-import -- The fixture inspects a real inherited file descriptor.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";

import { withDeskAuthorityPipe } from "./DeskAuthorityPipe.ts";

const fakeReceiver = `
import fcntl, os, select, stat, sys, time

def read_authority(fd):
    info = os.fstat(fd)
    assert stat.S_ISFIFO(info.st_mode) and info.st_nlink == 0 and info.st_uid == os.getuid()
    assert stat.S_IMODE(info.st_mode) == 0o600
    assert fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY
    assert not os.get_blocking(fd)
    os.set_inheritable(fd, False)
    os.set_blocking(fd, False)
    deadline = time.monotonic() + .25
    data = bytearray()
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError()
            try:
                part = os.read(fd, 33 - len(data))
            except BlockingIOError:
                select.select([fd], [], [], remaining)
                continue
            except InterruptedError:
                continue
            if not part:
                if len(data) != 32:
                    raise ValueError("short read")
                return data
            data.extend(part)
            if len(data) > 32:
                raise ValueError("excess bytes")
    finally:
        os.close(fd)

try:
    print(read_authority(3).hex())
except (ValueError, TimeoutError):
    sys.exit(2)
`;

function receive(fd: number) {
  return NodeChildProcess.spawnSync("python3", ["-c", fakeReceiver], {
    stdio: ["ignore", "pipe", "pipe", fd],
    encoding: "utf8",
    timeout: 2_000,
  });
}

it("gives the child a read-only nonblocking FIFO with exactly 32 bytes and confirmed EOF", () => {
  const key = Buffer.alloc(32, 42);
  const result = withDeskAuthorityPipe(key, receive);
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe(key.toString("hex"));
});

it.each([
  { bytes: 0, holdOpen: false },
  { bytes: 31, holdOpen: false },
  { bytes: 33, holdOpen: false },
  { bytes: 0, holdOpen: true },
  { bytes: 31, holdOpen: true },
  { bytes: 32, holdOpen: true },
])(
  "the fake Router rejects an invalid FIFO stream ($bytes bytes, open=$holdOpen)",
  ({ bytes, holdOpen }) => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desk-fifo-fixture-"));
    const fifo = NodePath.join(directory, "authority");
    let reader: number | undefined;
    let writer: number | undefined;
    try {
      NodeChildProcess.execFileSync("/usr/bin/mkfifo", ["-m", "600", fifo]);
      const flags = NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW;
      reader = NodeFS.openSync(fifo, NodeFS.constants.O_RDONLY | flags);
      writer = NodeFS.openSync(fifo, NodeFS.constants.O_WRONLY | flags);
      NodeFS.unlinkSync(fifo);
      NodeFS.writeSync(writer, Buffer.alloc(bytes, 42));
      if (!holdOpen) {
        NodeFS.closeSync(writer);
        writer = undefined;
      }
      const result = receive(reader);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(2);
    } finally {
      if (writer !== undefined) NodeFS.closeSync(writer);
      if (reader !== undefined) NodeFS.closeSync(reader);
      NodeFS.rmSync(directory, { recursive: true });
    }
  },
);
