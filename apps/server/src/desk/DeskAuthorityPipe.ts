// oxlint-disable effecttsgo/node-builtin-import -- Node passes numeric descriptors to the child unchanged.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export function withDeskAuthorityPipe<A>(key: Buffer, useReadFd: (fd: number) => A): A {
  const uid = process.getuid?.();
  if (uid === undefined || key.byteLength !== 32) {
    throw new Error("Desk authority requires a Unix UID and a 32-byte key.");
  }

  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desk-authority-"));
  const fifo = NodePath.join(directory, "authority");
  let reader: number | undefined;
  let writer: number | undefined;
  let fifoExists = false;
  let directoryExists = true;
  try {
    const info = NodeFS.lstatSync(directory);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) {
      throw new Error("Desk authority directory is not private.");
    }
    NodeChildProcess.execFileSync("/usr/bin/mkfifo", ["-m", "600", fifo], { stdio: "ignore" });
    fifoExists = true;
    const flags = NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW;
    reader = NodeFS.openSync(fifo, NodeFS.constants.O_RDONLY | flags);
    // Node opens file descriptors close-on-exec unless explicitly passed in child stdio.
    writer = NodeFS.openSync(fifo, NodeFS.constants.O_WRONLY | flags);
    const readInfo = NodeFS.fstatSync(reader);
    const writeInfo = NodeFS.fstatSync(writer);
    if (
      !readInfo.isFIFO() ||
      readInfo.uid !== uid ||
      (readInfo.mode & 0o777) !== 0o600 ||
      readInfo.dev !== writeInfo.dev ||
      readInfo.ino !== writeInfo.ino
    ) {
      throw new Error("Desk authority FIFO is not private.");
    }
    NodeFS.unlinkSync(fifo);
    fifoExists = false;
    NodeFS.rmdirSync(directory);
    directoryExists = false;
    if (NodeFS.fstatSync(reader).nlink !== 0 || NodeFS.writeSync(writer, key) !== key.byteLength) {
      throw new Error("Could not seed the detached Desk authority FIFO.");
    }
    const writerToClose = writer;
    writer = undefined;
    NodeFS.closeSync(writerToClose);
    return useReadFd(reader);
  } finally {
    if (writer !== undefined) NodeFS.closeSync(writer);
    if (reader !== undefined) NodeFS.closeSync(reader);
    if (fifoExists) NodeFS.unlinkSync(fifo);
    if (directoryExists) NodeFS.rmdirSync(directory);
  }
}
