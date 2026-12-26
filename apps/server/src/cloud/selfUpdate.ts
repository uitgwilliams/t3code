import { DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE } from "@t3tools/contracts/desktopBootstrap";
import {
  ServerSelfUpdateError,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import {
  CLI_RELEASE_BASE_URL_ENV,
  cliReleaseChannelOf,
  crossesReleaseTrack,
  desktopUpdateChannelOf,
} from "@t3tools/shared/cliRelease";
import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  managedUpdateMirror,
  managedUpdateRefusal,
  readUpdateMirror,
} from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  ensurePinnedRuntimeInstalled,
  isUnpublishedRelease,
  pinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
  prunePinnedRuntimes,
} from "./pinnedRuntime.ts";
import { bootServiceProgramOf, bootServiceUnitPath } from "./bootService.ts";
import { runStagedServicePreflight } from "./servicePreflight.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { decodeServiceUnit, isExactServiceVersion } from "./serviceProtocol.ts";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveServerSelfUpdateCapability, startBackgroundStaging } from "./backgroundStaging.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NpmRelease from "./npmRelease.ts";

const isPreflightBlocked = Schema.is(PinnedRuntimePreflightBlockedError);

export class ServerSelfUpdate extends Context.Service<
  ServerSelfUpdate,
  {
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly commitDesktopUpdate: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("t3/cloud/selfUpdate/ServerSelfUpdate") {}

/**
 * A server starting from the runtime its launcher settled on means runtimes left by earlier
 * updates can go. The boot service says so through its IPC context. The SSH launcher and the
 * install script's `t3` start this home's pinned runtime directly, without one.
 */
export const pruneRuntimes = Effect.fn("cloud.server_self_update.prune")(function* (input: {
  readonly baseDir: string;
  readonly managed: boolean;
  readonly staged?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const executablePath = yield* HostProcess.ExecutablePath;
  const { entryPath } = pinnedRuntimePaths(path, input.baseDir, packageJson.version, platform);
  // The executable path is resolved, so it names the real path of a symlinked T3 home.
  const realEntryPath = yield* fs.realPath(entryPath).pipe(Effect.orElseSucceed(() => entryPath));
  if (!input.managed && executablePath !== entryPath && executablePath !== realEntryPath) {
    return [];
  }
  const unitPath = yield* bootServiceUnitPath();
  // A stopped service's unit still names the launcher runtime it will start.
  const unit =
    unitPath === undefined
      ? Option.none<string>()
      : yield* fs.readFile(unitPath).pipe(Effect.map(decodeServiceUnit), Effect.option);
  const program = Option.flatMapNullishOr(unit, bootServiceProgramOf);
  // The unit may name it through another spelling of a symlinked T3 home.
  const references = Option.isNone(program)
    ? []
    : [
        program.value,
        yield* fs.realPath(program.value).pipe(Effect.orElseSucceed(() => program.value)),
      ];
  const removed = yield* prunePinnedRuntimes({
    baseDir: input.baseDir,
    keep: input.staged === undefined ? [packageJson.version] : [packageJson.version, input.staged],
    ...(input.managed && input.staged === undefined
      ? { preserveUpdateFor: packageJson.version }
      : {}),
    references,
  });
  if (removed.length > 0) {
    yield* Effect.logInfo("Removed unused t3 runtimes.", { versions: removed });
  }
  return removed;
});

/** The client checks this when planning; the host checks again because its database may have
 * moved on since (another client updated it). Stable and Nightly each build their own commits,
 * so crossing tracks needs the target release to know every migration this database holds. */
export function trackSwitchBlockReason(input: {
  readonly serverVersion: string;
  readonly targetVersion: string;
  readonly targetDatabaseMigration: number | undefined;
  /** Read only for a crossing; undefined when the database cannot be read. */
  readonly databaseMigration: () => number | undefined;
}): string | null {
  if (!crossesReleaseTrack(input.serverVersion, input.targetVersion)) return null;
  const databaseMigration = input.databaseMigration();
  if (input.targetDatabaseMigration === undefined || databaseMigration === undefined) {
    return `Cannot confirm this database works with t3@${input.targetVersion}. Switch tracks from Settings → About → Update track, which checks it first.`;
  }
  return input.targetDatabaseMigration < databaseMigration
    ? `This database has changes t3@${input.targetVersion} does not support yet; it stays on this release.`
    : null;
}

export const make = Effect.fn("cloud.server_self_update.make")(function* (background?: {
  readonly state: NonNullable<ServerEnvironment.ServerEnvironment["Service"]["stagedUpdate"]>;
  readonly settings: ServerSettings.ServerSettingsService["Service"]["getSettings"];
  readonly recheck?: Stream.Stream<void>;
  readonly npmRelease: NpmRelease.NpmRelease["Service"];
}) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const httpClient = yield* HttpClient.HttpClient;
  const mirror = managedUpdateMirror(policy.document);
  const releaseBaseUrl =
    mirror?.feedUrl ??
    Option.getOrUndefined(yield* Config.String(CLI_RELEASE_BASE_URL_ENV).pipe(Config.option));
  const inFlight = yield* Ref.make(false);
  const scope = yield* Effect.scope;
  const admission = yield* Semaphore.make(1);
  let staged:
    | {
        version: string;
        background: boolean;
        fiber: Fiber.Fiber<ReturnType<typeof pinnedRuntimePaths>, ServerSelfUpdateError>;
      }
    | undefined;
  // A refused runtime is deleted, so staging it again would download it on every retry.
  let refused: string | undefined;
  let retryBackground:
    | ((version: string) => Effect.Effect<boolean, ServerSelfUpdateError>)
    | undefined;

  yield* pruneRuntimes({ baseDir: serverConfig.baseDir, managed: launcher.managed }).pipe(
    Effect.forkScoped,
  );

  const capability = resolveServerSelfUpdateCapability({
    desktopManaged: serverConfig.mode === "desktop",
    launcherManaged: launcher.managed,
  });
  const failWith = (reason: string, cause?: unknown) =>
    cause === undefined
      ? new ServerSelfUpdateError({ reason })
      : new ServerSelfUpdateError({ reason, cause });

  const crossesTrackUnsafely = (input: ServerSelfUpdateInput) =>
    trackSwitchBlockReason({
      serverVersion: packageJson.version,
      targetVersion: input.targetVersion,
      targetDatabaseMigration: input.targetDatabaseMigration,
      databaseMigration: () => databaseMigrationHead(serverConfig.dbPath),
    });

  const prepareRuntime = Effect.fn("ServerSelfUpdate.prepareRuntime")(function* (
    targetVersion: string,
    launcherProtocol: NonNullable<typeof launcher.protocol>,
    progress?: (percent: number) => Effect.Effect<void>,
    preflightAlreadyPassed = false,
  ) {
    return yield* ensurePinnedRuntimeInstalled({
      baseDir: serverConfig.baseDir,
      version: targetVersion,
      fs,
      path,
      runner,
      httpClient,
      platform,
      arch,
      releaseBaseUrl,
      requirePublishedRelease: mirror !== undefined,
      preflightAlreadyPassed,
      ...(progress === undefined ? {} : { onDownloadPercent: progress }),
      validate: (runtime) =>
        runStagedServicePreflight({
          runner,
          runtime,
          targetVersion,
          databasePath: serverConfig.dbPath,
          launcherProtocol,
        }),
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (error._tag === "PinnedRuntimePreflightBlockedError") {
            return yield* failWith(error.reason, error);
          }
          if (mirror !== undefined && isUnpublishedRelease(error)) {
            const mirrorStatus = yield* readUpdateMirror(
              mirror,
              cliReleaseChannelOf(packageJson.version),
            ).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(HostProcess.Platform, platform),
              Effect.provideService(HostProcess.Architecture, arch),
            );
            return yield* new ServerSelfUpdateError({
              reason: `${mirror.organization}'s update mirror has no t3@${targetVersion} for this machine.`,
              mirrorMissingVersion: mirrorStatus,
            });
          }
          const downloadFailure = [
            error.httpStatus === undefined ? undefined : `HTTP ${error.httpStatus}`,
            error.downloadHost === undefined ? undefined : `from ${error.downloadHost}`,
          ]
            .filter((part) => part !== undefined)
            .join(" ");
          return yield* failWith(
            `Could not prepare t3@${targetVersion} while ${error.step}${downloadFailure ? ` (${downloadFailure})` : ""}.`,
            error,
          );
        }),
      ),
    );
  });

  const update = Effect.fn("cloud.server_self_update.update")(function* (
    input: ServerSelfUpdateInput,
    reportProgress: (
      stage: ServerSelfUpdateProgressStage,
    ) => Effect.Effect<void, ServerSelfUpdateError> = () => Effect.void,
    onHandoffAccepted: () => Effect.Effect<void> = () => Effect.void,
    backgroundProgress?: (percent: number) => Effect.Effect<void>,
  ): Effect.fn.Return<ServerSelfUpdateResult, ServerSelfUpdateError> {
    const policyRefusal = managedUpdateRefusal(
      policy.document,
      capability === "boot-service" ? cliReleaseChannelOf(input.targetVersion.trim()) : undefined,
    );
    if (policyRefusal !== undefined) {
      return yield* failWith(policyRefusal);
    }
    if (capability === "desktop-managed") {
      if (input.stageOnly === true)
        return yield* failWith("This server updates with its desktop app.");
      const unsafeCrossing = input.channel === undefined ? null : crossesTrackUnsafely(input);
      if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
      if (desktopAppUpdate.available) {
        return yield* desktopAppUpdate.run(reportProgress, {
          targetVersion: input.targetVersion,
          ...(input.channel === undefined ? {} : { channel: input.channel }),
        });
      }
      return yield* failWith(
        "This server is managed by the T3 Code desktop app on its machine; update the desktop app to update it.",
      );
    }
    // The target must accept the launcher that will run it, which can be older than this server.
    const launcherProtocol = launcher.protocol;
    if (capability === null || launcherProtocol === undefined) {
      return yield* failWith(
        "Remote updates require the T3 Code background service. Run `t3 service install` on the server machine.",
      );
    }

    const unsafeCrossing = crossesTrackUnsafely(input);
    if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
    const targetVersion = input.targetVersion.trim();
    if (!isExactServiceVersion(targetVersion)) {
      return yield* failWith(`'${targetVersion}' is not an exact t3 version.`);
    }
    if (input.stageOnly === true && crossesReleaseTrack(packageJson.version, targetVersion)) {
      return yield* failWith("This server cannot stage an update for another release track.");
    }
    if (input.stageOnly === true && input.retryBackground === true) {
      if (retryBackground === undefined || !(yield* retryBackground(targetVersion))) {
        return yield* failWith("This background download is no longer waiting to retry.");
      }
      return { targetVersion, method: "boot-service" };
    }

    if (input.stageOnly === true) {
      const fiber = yield* admission.withPermit(
        Effect.gen(function* () {
          if (yield* Ref.get(inFlight)) {
            return yield* failWith("A server update is already in progress.");
          }
          if (staged !== undefined && staged.fiber.pollUnsafe() === undefined) {
            if (staged.version === targetVersion) return staged.fiber;
            if (!staged.background)
              return yield* failWith("A server update is already in progress.");
            yield* Fiber.interrupt(staged.fiber);
          }
          const fiber = yield* prepareRuntime(
            targetVersion,
            launcherProtocol,
            backgroundProgress,
          ).pipe(Effect.forkIn(scope));
          staged = { version: targetVersion, background: backgroundProgress !== undefined, fiber };
          return fiber;
        }),
      );
      yield* reportProgress("downloading");
      yield* Fiber.join(fiber);
      return { targetVersion, method: "boot-service" };
    }

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const existing = yield* admission.withPermit(
          Effect.gen(function* () {
            if (yield* Ref.getAndSet(inFlight, true)) {
              return yield* failWith("A server update is already in progress.");
            }
            return staged;
          }),
        );

        return yield* restore(
          Effect.gen(function* () {
            yield* reportProgress("downloading");
            if (existing !== undefined && existing.version !== targetVersion) {
              yield* Fiber.interrupt(existing.fiber);
            }
            // A failed background fetch is retried inline by an explicit update.
            const matching = existing?.version === targetVersion ? existing : undefined;
            const completed = matching?.fiber.pollUnsafe();
            const joined =
              matching !== undefined && completed === undefined
                ? yield* Fiber.await(matching.fiber)
                : undefined;
            const paths =
              joined?._tag === "Success"
                ? joined.value
                : yield* prepareRuntime(
                    targetVersion,
                    launcherProtocol,
                    undefined,
                    matching?.background === true && completed?._tag === "Success",
                  );
            yield* reportProgress("installing");
            const updateId = yield* Effect.uninterruptible(
              launcher.requestUpdate({ targetVersion, dbPath: serverConfig.dbPath }).pipe(
                Effect.mapError((error) =>
                  failWith(
                    error._tag === "ServiceLauncherRejectedError"
                      ? error.reason
                      : "Could not ask the service launcher to activate the prepared update.",
                    error,
                  ),
                ),
                // The launcher stops this server next; one from before its serving lock holds nothing
                // until the new server starts, so this marker is what an SSH launch waits on.
                Effect.tap(() =>
                  DesktopUpdateMarker.publish(
                    path.join(
                      serverConfig.baseDir,
                      "runtime",
                      DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
                    ),
                  ).pipe(
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.ignore({ log: true }),
                  ),
                ),
                Effect.tap(() => onHandoffAccepted()),
              ),
            );

            yield* Effect.logInfo("Server update prepared; handing off to the service launcher.", {
              updateId,
              targetVersion,
              runtimePath: paths.entryPath,
            });
            return { targetVersion, method: "boot-service" as const, updateId };
          }),
        ).pipe(Effect.onError(() => Ref.set(inFlight, false)));
      }),
    );
  });

  if (
    background !== undefined &&
    capability === "boot-service" &&
    launcher.protocol !== undefined &&
    serverConfig.devUrl === undefined
  ) {
    const channel = cliReleaseChannelOf(packageJson.version);
    retryBackground = yield* startBackgroundStaging({
      currentVersion: packageJson.version,
      state: background.state,
      recheck: background.recheck ?? Stream.empty,
      enabled:
        managedUpdateRefusal(policy.document, channel) !== undefined || channel === "preview"
          ? Effect.succeed(false)
          : background.settings.pipe(
              Effect.map((settings) => settings.backgroundUpdateDownload),
              Effect.orElseSucceed(() => false),
            ),
      newestVersion:
        mirror === undefined
          ? background.npmRelease.get({ spec: desktopUpdateChannelOf(packageJson.version) }).pipe(
              Effect.map((release) => release?.version),
              Effect.orElseSucceed(() => undefined),
            )
          : readUpdateMirror(mirror, channel).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(HostProcess.Platform, platform),
              Effect.provideService(HostProcess.Architecture, arch),
              Effect.map((release) => release.newestVersion),
            ),
      isRefused: (version) => version === refused,
      prepare: (version, progress) =>
        update({ targetVersion: version, stageOnly: true }, undefined, undefined, progress).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              if (isPreflightBlocked(error.cause)) refused = version;
            }),
          ),
          Effect.asVoid,
        ),
      cancel: (version) =>
        admission.withPermit(
          Effect.gen(function* () {
            if (staged?.version === version && staged.background && !(yield* Ref.get(inFlight))) {
              yield* Fiber.interrupt(staged.fiber);
            }
          }),
        ),
      prune: (staged) =>
        admission.withPermit(
          Effect.gen(function* () {
            if (yield* Ref.get(inFlight)) return;
            yield* pruneRuntimes({
              baseDir: serverConfig.baseDir,
              managed: true,
              ...(staged === undefined ? {} : { staged }),
            }).pipe(
              Effect.ignore({ log: true }),
              Effect.provideService(ProcessRunner.ProcessRunner, runner),
              Effect.provideService(Path.Path, path),
              Effect.provideService(FileSystem.FileSystem, fs),
            );
          }),
        ),
      cached: (version) =>
        fs
          .exists(pinnedRuntimePaths(path, serverConfig.baseDir, version, platform).entryPath)
          .pipe(Effect.orElseSucceed(() => false)),
    });
  }

  return ServerSelfUpdate.of({
    update,
    commitDesktopUpdate: Effect.fn("ServerSelfUpdate.commitDesktopUpdate")(
      function (requestId, onHandoffAccepted) {
        return desktopAppUpdate.commit(requestId, onHandoffAccepted);
      },
    ),
  });
});

export const layer = Layer.effect(
  ServerSelfUpdate,
  Effect.gen(function* () {
    const { stagedUpdate, updateMirrorChanges } = yield* ServerEnvironment.ServerEnvironment;
    const settings = yield* ServerSettings.ServerSettingsService;
    const npmRelease = yield* NpmRelease.NpmRelease;
    return yield* make(
      stagedUpdate === undefined
        ? undefined
        : {
            state: stagedUpdate,
            settings: settings.getSettings,
            recheck: Stream.merge(
              settings.streamChanges.pipe(
                Stream.map((change) => change.backgroundUpdateDownload),
                Stream.changes,
              ),
              (updateMirrorChanges ?? Stream.empty).pipe(
                Stream.filter((mirror) => mirror.newestVersion !== undefined),
              ),
            ).pipe(Stream.map(() => undefined)),
            npmRelease,
          },
    );
  }),
).pipe(Layer.provide(ProcessRunner.layer));

// The update outlives client sockets; progress offers to a closed queue are ignored.
export const updateProgressStream = (
  selfUpdate: ServerSelfUpdate["Service"],
  input: ServerSelfUpdateInput,
) =>
  Stream.callback<ServerSelfUpdateProgressEvent, ServerSelfUpdateError>((queue) => {
    const offer = (event: ServerSelfUpdateProgressEvent) =>
      Queue.offer(queue, event).pipe(Effect.ignore);

    return selfUpdate
      .update(input, (stage) => offer({ type: "progress", stage }))
      .pipe(
        Effect.flatMap((result) => offer({ type: "complete", result })),
        Effect.catchTags({
          ServerSelfUpdateError: (error) => Queue.fail(queue, error).pipe(Effect.ignore),
        }),
        Effect.andThen(Queue.end(queue).pipe(Effect.ignore)),
        Effect.forkDetach,
      );
  });
