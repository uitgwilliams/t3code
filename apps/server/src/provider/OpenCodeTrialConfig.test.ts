// oxlint-disable effecttsgo/node-builtin-import -- Coordinate a real replacement during the native read.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import { readOpenCodeTrialConfig } from "./OpenCodeTrialConfig.ts";

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "reads private configs and logs only the category of each distinct refusal",
  () => {
    const logs: Array<{ message: unknown; output: string }> = [];
    const logger = Logger.make((entry) => {
      logs.push({ message: entry.message, output: Logger.formatJson.log(entry) });
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const marker = "synthetic-secret-marker";
      const home = yield* fs.makeTempDirectoryScoped({ prefix: marker });
      const directory = path.join(home, ".config", "uit-agent");
      const file = path.join(directory, "opencode-trials.json");
      const read = readOpenCodeTrialConfig().pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
      assert.isNull(yield* read);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.chmod(path.join(home, ".config"), 0o700);
      yield* fs.chmod(directory, 0o700);
      assert.isNull(yield* read);
      assert.deepStrictEqual(logs, []);
      yield* fs.writeFileString(file, '{"schema":1}');
      yield* fs.chmod(file, 0o600);
      assert.deepStrictEqual(yield* read, { schema: 1 });
      yield* fs.chmod(directory, 0o770);
      assert.isNull(yield* read);
      assert.isNull(yield* read);
      yield* fs.chmod(directory, 0o700);
      yield* fs.writeFileString(file, `{"schema":"${marker}","schema":1}`);
      assert.isNull(yield* read);
      yield* fs.writeFileString(file, '{"schema":1}');
      yield* fs.chmod(file, 0o644);
      assert.isNull(yield* read);
      yield* fs.chmod(file, 0o600);
      assert.deepStrictEqual(yield* read, { schema: 1 });
      yield* fs.chmod(file, 0o644);
      assert.isNull(yield* read);
      yield* fs.chmod(file, 0o600);

      const replacement = path.join(home, "replacement.json");
      yield* fs.writeFileString(replacement, `{"value":"${marker}"}`);
      yield* fs.chmod(replacement, 0o600);
      {
        const NodeFSP = NodeFS.promises;
        const { lstat } = NodeFSP;
        using _sync = { [Symbol.dispose]: NodeModule.syncBuiltinESMExports };
        using _replace = vi
          .spyOn(NodeFSP, "lstat")
          .mockImplementationOnce(async (entry, options) => {
            await NodeFSP.rename(replacement, file);
            return lstat(entry, options);
          });
        NodeModule.syncBuiltinESMExports();
        assert.isNull(yield* read);
      }
      {
        const NodeFSP = NodeFS.promises;
        const { open } = NodeFSP;
        using _sync = { [Symbol.dispose]: NodeModule.syncBuiltinESMExports };
        using _unreadable = vi.spyOn(NodeFSP, "open").mockImplementation(async (entry, ...args) => {
          const handle = await open(entry, ...args);
          if (typeof entry === "string" && entry.endsWith("/opencode-trials.json"))
            vi.spyOn(handle, "read").mockRejectedValueOnce(new Error(marker));
          return handle;
        });
        NodeModule.syncBuiltinESMExports();
        assert.isNull(yield* read);
      }
      const target = path.join(home, "other.json");
      yield* fs.rename(file, target);
      yield* fs.symlink(target, file);
      assert.isNull(yield* read);
      assert.deepStrictEqual(
        logs.map(({ message }) => message),
        [
          "unsafe-file",
          "malformed",
          "unsafe-file",
          "unsafe-file",
          "changed-during-read",
          "unreadable",
        ].map((reason) => [`OpenCode trial config refused (${reason}).`]),
      );
      assert.isFalse(logs.some(({ output }) => output.includes(marker)));
    }).pipe(
      Effect.provide(
        Layer.merge(NodeServices.layer, Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  },
);
