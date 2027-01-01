import {
  HaloWatchOpenUrl,
  HaloWatchRows,
  type HaloWatchRowsResult,
  HaloWatchSummary,
  type HaloWatchSummaryResult,
} from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Check the executable and its ancestors without following links.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import { runBoundedHostCommand } from "../operations/uitLeadSource.ts";

const unavailable = { state: "unavailable", message: "Watch unavailable" } as const;
const disabled = { state: "disabled" } as const;
const maxStdoutBytes = 1024 * 1024;
const cacheMillis = 60_000;
const stdoutTargets = { summary: 4 * 1024, rows: 640 * 1024 };

export class HaloWatchService extends Context.Service<
  HaloWatchService,
  {
    readonly summary: () => Effect.Effect<typeof HaloWatchSummaryResult.Type>;
    readonly rows: () => Effect.Effect<typeof HaloWatchRowsResult.Type>;
  }
>()("t3/halo/HaloWatchService") {}

const isTrustedExporter = Effect.fn("HaloWatchService.isTrustedExporter")(function* (
  path: Path.Path,
  binary: string,
) {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || !path.isAbsolute(binary) || path.normalize(binary) !== binary)
    return false;
  return yield* Effect.tryPromise({
    try: async () => {
      const file = await NodeFSP.lstat(binary);
      if (!file.isFile() || file.uid !== uid || (file.mode & 0o022) !== 0) return false;
      for (let dir = path.dirname(binary); ; dir = path.dirname(dir)) {
        const ancestor = await NodeFSP.lstat(dir);
        // The installation may share its ancestor directories with the account's private group.
        if (
          !ancestor.isDirectory() ||
          (ancestor.uid !== uid && ancestor.uid !== 0) ||
          (ancestor.mode & 0o002) !== 0 ||
          ((ancestor.mode & 0o020) !== 0 && ancestor.gid !== gid)
        ) {
          return false;
        }
        if (dir === path.dirname(dir)) return true;
      }
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false));
});

const decodeSummary = Schema.decodeUnknownOption(Schema.fromJsonString(HaloWatchSummary));
const decodeRows = Schema.decodeUnknownOption(Schema.fromJsonString(HaloWatchRows));
const isOpenUrl = Schema.is(HaloWatchOpenUrl);

const make = Effect.fn("HaloWatchService.make")(function* (config: {
  readonly binary: string;
  readonly home: string;
  readonly openUrl: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const approvedUrl = isOpenUrl(config.openUrl) ? config.openUrl : undefined;

  const run = Effect.fn("HaloWatchService.run")(function* (form: "summary" | "rows") {
    if (approvedUrl === undefined || !(yield* isTrustedExporter(path, config.binary)))
      return undefined;
    const result = yield* runBoundedHostCommand(spawner, {
      binary: config.binary,
      args: [form],
      env: {
        HOME: config.home,
        PATH: "/usr/bin:/bin",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        TZ: "UTC",
      },
      stdoutLimit: maxStdoutBytes,
      stderrLimit: 16 * 1024,
      timeout: "25 seconds",
      logName: "Halo Watch exporter stderr",
    });
    if (result.kind !== "exited" || result.exitCode !== 0 || result.stdout.invalidUtf8)
      return undefined;
    if (result.stdoutBytes > stdoutTargets[form]) {
      yield* Effect.logDebug("Halo Watch exporter exceeded the output target").pipe(
        Effect.annotateLogs({ form, bytes: result.stdoutBytes }),
      );
    }
    return result.stdout.text;
  });

  const cacheRead = Effect.fn("HaloWatchService.cacheRead")(function* <
    A extends { readonly state: string; readonly good_until: string | null },
  >(read: Effect.Effect<A | typeof unavailable>) {
    const cached = yield* read.pipe(
      Effect.flatMap((watch) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          const until =
            "good_until" in watch && watch.good_until !== null ? Date.parse(watch.good_until) : now;
          return { watch, ttl: until > now ? Math.min(cacheMillis, until - now) : cacheMillis };
        }),
      ),
      Effect.cachedWithTTL((exit) =>
        Duration.millis(Exit.isSuccess(exit) ? exit.value.ttl : cacheMillis),
      ),
    );
    return Effect.zipWith(cached, Clock.currentTimeMillis, ({ watch }, now) =>
      (watch.state === "urgent" || watch.state === "nothing-urgent") &&
      "good_until" in watch &&
      watch.good_until !== null &&
      Date.parse(watch.good_until) <= now
        ? { ...watch, state: "old" as const }
        : watch,
    );
  });

  const summary = yield* cacheRead(
    run("summary").pipe(
      Effect.map((text) => {
        if (text === undefined) return unavailable;
        const decoded = decodeSummary(text);
        return Option.isSome(decoded) && decoded.value.open_url === approvedUrl
          ? decoded.value
          : unavailable;
      }),
    ),
  );
  const rows = yield* cacheRead(
    run("rows").pipe(
      Effect.map(
        (text) =>
          (text !== undefined ? Option.getOrUndefined(decodeRows(text)) : undefined) ?? unavailable,
      ),
    ),
  );

  return HaloWatchService.of({
    summary: Effect.fn("HaloWatchService.summary")(() => summary),
    rows: Effect.fn("HaloWatchService.rows")(() => rows),
  });
});

export const layer = (config: Parameters<typeof make>[0]) =>
  Layer.effect(HaloWatchService, make(config));

export const layerDisabled = Layer.succeed(HaloWatchService, {
  summary: Effect.fn("HaloWatchService.summaryDisabled")(() => Effect.succeed(disabled)),
  rows: Effect.fn("HaloWatchService.rowsDisabled")(() => Effect.succeed(disabled)),
});

export const layerHost = Layer.unwrap(
  Effect.gen(function* () {
    const enabled = yield* Config.String("T3CODE_HALO_WATCH_ENABLED").pipe(Config.withDefault(""));
    if (enabled !== "1") return layerDisabled;
    const openUrl = yield* Config.String("T3CODE_HALO_WATCH_OPEN_URL").pipe(Config.withDefault(""));
    const path = yield* Path.Path;
    const home = NodeOS.homedir();
    return layer({
      binary: path.join(home, ".local", "libexec", "uit-halo-watch-g3"),
      home,
      openUrl,
    });
  }),
);
