import {
  OPERATIONS_FEED_SCHEMA,
  OperationsFeed,
  type OperationsFeedEvent,
} from "@t3tools/contracts/operations/feed";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  isStateInsidePrimaryUserdata,
  isTrustedHostBinary,
  runBoundedHostCommand,
  type UitLeadConfig,
} from "./uitLeadSource.ts";

export type OperationsFeedFailureReason = Extract<
  OperationsFeedEvent,
  { readonly _tag: "failed" }
>["reason"];
export type OperationsFeedReadResult =
  | { readonly kind: "feed"; readonly feed: OperationsFeed }
  | { readonly kind: "failed"; readonly reason: OperationsFeedFailureReason };

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeFeed = Schema.decodeUnknownOption(OperationsFeed);
const failed = (reason: OperationsFeedFailureReason): OperationsFeedReadResult => ({
  kind: "failed",
  reason,
});

export const makeUitDeskFeedSource = Effect.fn("OperationsSources.makeUitDeskFeedSource")(
  function* (config: UitLeadConfig) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const read = Effect.fn("OperationsSources.readUitDeskFeed")(function* () {
      if (
        !config.enabled ||
        (yield* isStateInsidePrimaryUserdata(fs, path, config.stateDir, config.primaryUserdata)) !==
          "inside" ||
        !(yield* isTrustedHostBinary(path, config.binary))
      )
        return failed("not_available");

      const run = yield* runBoundedHostCommand(spawner, {
        binary: config.binary,
        args: ["feed", "--json"],
        env: {
          HOME: config.home,
          USER: config.user,
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
          TZ: "UTC",
          PATH: "/usr/bin:/bin",
        },
        stdoutLimit: 1024 * 1024,
        stderrLimit: 16 * 1024,
        timeout: "25 seconds",
        logName: "uit-desk stderr",
      });
      const logFailure = (reason: string, exitCode: number | null) =>
        Effect.logDebug("uit-desk feed failed").pipe(
          Effect.annotateLogs({
            reason,
            exitCode,
            stdoutBytes: run.stdoutBytes,
            stderrBytes: run.stderrBytes,
          }),
        );
      if (run.kind === "error") {
        yield* logFailure(run.code, null);
        return failed("read_failed");
      }
      if (run.exitCode !== 0 && run.exitCode !== 2) return failed("read_failed");
      if (run.exitCode === 2 && !run.stdout.invalidUtf8 && run.stdout.text.trim() === "")
        return failed("not_available");
      if (run.stdout.invalidUtf8) return failed("read_failed");

      const parsed = decodeJson(run.stdout.text);
      if (Option.isNone(parsed)) {
        yield* logFailure("invalid_json", run.exitCode);
        return failed("read_failed");
      }
      const doc = parsed.value;
      const schema =
        typeof doc === "object" && doc !== null && !Array.isArray(doc)
          ? (doc as { schema?: unknown }).schema
          : undefined;
      if (typeof schema === "string" && schema !== OPERATIONS_FEED_SCHEMA) {
        yield* logFailure("unsupported_format", run.exitCode);
        return failed("unsupported_format");
      }
      const decoded = decodeFeed(doc);
      if (Option.isSome(decoded)) return { kind: "feed", feed: decoded.value } as const;
      yield* logFailure("invalid_shape", run.exitCode);
      return failed("read_failed");
    });

    return { read };
  },
);
