// oxlint-disable effecttsgo/node-builtin-import -- The fixture inspects a real inherited file descriptor.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { expect, it } from "@effect/vitest";

import { withDeskAuthorityPipe } from "./DeskAuthorityPipe.ts";

it("gives the child a read-only, owner-matched FIFO with no filesystem links", () => {
  const key = Buffer.alloc(32, 42);
  const result = withDeskAuthorityPipe(key, (fd) => {
    const info = NodeFS.fstatSync(fd);
    expect(info.isFIFO()).toBe(true);
    expect(info.uid).toBe(process.getuid?.());
    expect(info.nlink).toBe(0);
    expect(info.mode & 0o777).toBe(0o600);
    return NodeChildProcess.execFileSync(
      "python3",
      [
        "-c",
        "import fcntl, os, stat; s = os.fstat(3); assert stat.S_ISFIFO(s.st_mode) and s.st_nlink == 0 and s.st_uid == os.getuid(); assert fcntl.fcntl(3, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY; print(os.read(3, 33).hex()); assert os.read(3, 1) == b''",
      ],
      { stdio: ["ignore", "pipe", "pipe", fd], encoding: "utf8" },
    );
  });
  expect(result.trim()).toBe(key.toString("hex"));
});
