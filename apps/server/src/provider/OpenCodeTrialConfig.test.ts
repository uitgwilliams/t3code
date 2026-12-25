import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readOpenCodeTrialConfig } from "./OpenCodeTrialConfig.ts";

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "reads the private Router config and refuses malformed, public, or linked files",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const directory = path.join(home, ".config", "uit-agent");
      const file = path.join(directory, "opencode-trials.json");
      const read = readOpenCodeTrialConfig().pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
      assert.isNull(yield* read);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.chmod(path.join(home, ".config"), 0o700);
      yield* fs.chmod(directory, 0o700);
      yield* fs.writeFileString(file, '{"schema":1}');
      yield* fs.chmod(file, 0o600);
      assert.deepStrictEqual(yield* read, { schema: 1 });
      yield* fs.chmod(directory, 0o770);
      assert.isNull(yield* read);
      yield* fs.chmod(directory, 0o700);
      yield* fs.writeFileString(file, '{"schema":1,"schema":1}');
      assert.isNull(yield* read);
      yield* fs.writeFileString(file, '{"schema":1}');
      yield* fs.chmod(file, 0o644);
      assert.isNull(yield* read);
      yield* fs.chmod(file, 0o600);
      const target = path.join(home, "other.json");
      yield* fs.rename(file, target);
      yield* fs.symlink(target, file);
      assert.isNull(yield* read);
    }).pipe(Effect.provide(NodeServices.layer)),
);
