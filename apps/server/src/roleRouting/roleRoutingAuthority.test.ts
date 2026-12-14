// oxlint-disable effecttsgo/node-builtin-import -- Inspect the native writer's temporary FIFO and directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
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

const now = 1_790_000_000_000;
const fs = NodeFS.promises;

async function tempDirectory() {
  const directory = await fs.mkdtempDisposable(NodePath.join(NodeOS.tmpdir(), "roles-test-"));
  vi.stubEnv("TMPDIR", directory.path);
  return {
    path: directory.path,
    async [Symbol.asyncDispose]() {
      vi.unstubAllEnvs();
      await directory.remove();
    },
  };
}

it.live("signs a verified operation and hands the router an unlinked read-only private FIFO", () =>
  Effect.promise(async (signal) => {
    const writer = createRoleRoutingWriter("python3", ["-c", verify, "positive"]);
    const output = await writer(input, owner, signal, now);
    expect(output).toEqual({ exitCode: 0, stdout: { revision: 7, mode: 0o600 } });
  }),
);

it.live.each(["plain-pipe", "linked-fifo"])("rejects a %s in the fake router", (fixture) =>
  Effect.promise(async (signal) => {
    const writer = createRoleRoutingWriter("python3", ["-c", verify, fixture]);
    const output = await writer(input, owner, signal, now);
    expect(output).toEqual({ exitCode: 4, stdout: { error: "caller_unauthorized" } });
  }),
);

it.live.each([
  {
    condition: "the Router dies from a signal",
    script: "import os, signal; os.kill(os.getpid(), signal.SIGKILL)",
  },
  {
    condition: "Router stdout exceeds 256 KiB",
    script: "import json; print(json.dumps({'revision': 7, 'padding': 'x' * (256 * 1024)}))",
  },
])("returns no result and removes the authority directory when $condition", ({ script }) =>
  Effect.promise(async (signal) => {
    await using temp = await tempDirectory();
    const writer = createRoleRoutingWriter("python3", ["-c", script]);
    expect(await writer(input, owner, signal, now)).toBeNull();
    expect(await fs.readdir(temp.path)).toEqual([]);
  }),
);

it.live("removes a non-private authority directory before returning early", () =>
  Effect.promise(async (signal) => {
    await using temp = await tempDirectory();
    const { lstat } = fs;
    using _lstat = vi.spyOn(fs, "lstat").mockImplementationOnce(async (directory) => {
      await fs.chmod(directory, 0o755);
      return lstat(directory);
    });
    const writer = createRoleRoutingWriter("python3", ["-c", 'print("{}")']);
    expect(await writer(input, owner, signal, now)).toBeNull();
    expect(await fs.readdir(temp.path)).toEqual([]);
  }),
);

it.live("removes the FIFO and authority directory when opening the FIFO fails", () =>
  Effect.promise(async (signal) => {
    await using temp = await tempDirectory();
    const openError = new Error("Cannot open fixture FIFO");
    using _open = vi.spyOn(fs, "open").mockImplementationOnce(async (path) => {
      expect((await fs.lstat(path)).isFIFO()).toBe(true);
      throw openError;
    });
    const writer = createRoleRoutingWriter("python3", ["-c", 'print("{}")']);
    await expect(writer(input, owner, signal, now)).rejects.toBe(openError);
    expect(await fs.readdir(temp.path)).toEqual([]);
  }),
);
