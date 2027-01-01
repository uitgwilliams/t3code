import * as NodeWorkerThreads from "node:worker_threads";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { rawAsset } from "../rawAsset.ts";

type Operation =
  | {
      readonly operation: "snapshot";
      readonly sourcePath: string;
      readonly snapshotPath: string;
      readonly incremental: boolean;
    }
  | { readonly operation: "verify"; readonly sourcePath: string; readonly snapshotPath: string }
  | { readonly operation: "recover"; readonly snapshotPath: string };

class DatabaseSnapshotError extends Schema.TaggedError<DatabaseSnapshotError>()(
  "DatabaseSnapshotError",
  { operation: Schema.Literals(["snapshot", "verify", "recover"]), cause: Schema.Defect() },
) {}

export const runDatabaseSnapshotWorker = Effect.fn("DatabaseSnapshotWorker.run")(
  (workerData: Operation) =>
    Effect.callback<void, DatabaseSnapshotError>((resume) => {
      const fail = (cause: unknown) =>
        resume(Effect.fail(new DatabaseSnapshotError({ operation: workerData.operation, cause })));
      let worker: NodeWorkerThreads.Worker;
      try {
        worker = new NodeWorkerThreads.Worker(rawAsset("persistence/snapshot.raw.cjs"), {
          eval: true,
          execArgv: [],
          workerData,
        });
      } catch (cause) {
        fail(cause);
        return;
      }
      worker.once("error", fail);
      worker.once("exit", (code) =>
        code === 0 ? resume(Effect.void) : fail(new Error(`Snapshot worker exited with ${code}`)),
      );
      // Wait for SQLite to release the files before the caller's scope removes them.
      return Effect.promise(() => worker.terminate());
    }),
);
