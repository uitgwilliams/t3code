import type { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";
import {
  hasOpenCodePrivateModeOption,
  openCodePrivateTaskSha256,
  OpenCodePrivateRefusalError,
  readOpenCodePrivateSwitch,
} from "./OpenCodePrivateAdmission.ts";
import { OpenCodePrivateAdmissionStore } from "./OpenCodePrivateAdmissionStore.ts";
import {
  inspectOpenCodeProjectRemote,
  qualifyOpenCodePrivateRepo,
} from "./OpenCodeProjectRemote.ts";

export const canonicalPrivateSelectionJson = (selection: ModelSelection) =>
  JSON.stringify({
    instanceId: selection.instanceId,
    model: selection.model,
    options: [...(selection.options ?? [])].toSorted((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ),
  });

const isRefusal = Schema.is(OpenCodePrivateRefusalError);
const checkFailed = () => new OpenCodePrivateRefusalError({ reason: "private-check-failed" });

export const privateStartBoundary = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.withTracerEnabled(false),
    Effect.updateContext<R, R>((ctx) => Context.omit(Tracer.ParentSpan)(ctx) as Context.Context<R>),
    Effect.provideService(References.MinimumLogLevel, "None"),
    Effect.catchCause((cause) => {
      if (Cause.hasInterrupts(cause)) return Effect.interrupt;
      const error = Option.getOrUndefined(Cause.findErrorOption(cause));
      return Effect.fail(isRefusal(error) ? error : checkFailed());
    }),
  );

export const makeOpenCodePrivateStartCheck = Effect.fnUntraced(function* () {
  const admissions = yield* OpenCodePrivateAdmissionStore;
  const projects = Option.getOrUndefined(yield* Effect.serviceOption(ProjectStoreV2));
  const git = Option.getOrUndefined(yield* Effect.serviceOption(VcsProcess));
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const fs = yield* FileSystem.FileSystem;
  return Effect.fnUntraced(function* (input: {
    readonly driver: ProviderDriverKind;
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly selection: ModelSelection;
    readonly baseCommit: string;
    readonly messageId?: MessageId;
    readonly messageText: string;
    readonly cwd: string | null;
    readonly folders: ReadonlyArray<string>;
  }) {
    const mismatch = new OpenCodePrivateRefusalError({ reason: "receipt-mismatch" });
    if (input.driver !== "opencode" || !hasOpenCodePrivateModeOption(input.selection.options))
      return yield* mismatch;
    const admission = yield* admissions.findByThreadId(input.threadId);
    if (Option.isNone(admission))
      return yield* new OpenCodePrivateRefusalError({ reason: "receipt-missing" });
    const row = admission.value;
    if (
      row.threadId !== input.threadId ||
      IdAllocator.derive.delegatedTaskThread({ commandId: row.commandId }) !== input.threadId ||
      (input.messageId !== undefined &&
        IdAllocator.derive.delegatedTaskMessage({ commandId: row.commandId }) !==
          input.messageId) ||
      !input.messageText.isWellFormed() ||
      openCodePrivateTaskSha256(input.messageText) !== row.taskSha256 ||
      row.projectId !== input.projectId ||
      !/^[0-9a-f]{40}$/.test(row.baseCommit) ||
      row.baseCommit !== input.baseCommit ||
      row.selectionJson !== canonicalPrivateSelectionJson(input.selection)
    )
      return yield* mismatch;

    const checkSwitch = readOpenCodePrivateSwitch({
      expectedPolicySha256: row.policySha256,
      expiresAt: row.expiresAt,
    });
    const { policy } = yield* checkSwitch;
    if (!projects || !git || !path) return yield* checkFailed();
    const project = yield* projects.get(input.projectId);
    const repo = policy.repos.find((entry) => entry.projectId === input.projectId)?.repo;
    const expectedRepo = repo === undefined ? undefined : qualifyOpenCodePrivateRepo(repo);
    if (Option.isNone(project) || expectedRepo === undefined) return yield* mismatch;

    const home = yield* HostProcess.HomeDirectory;
    const gitConfig = ["-c", "core.fsmonitor=false", "-c", "core.commitGraph=false"];
    const gitEnv = {
      GIT_CONFIG: undefined,
      GIT_CONFIG_COUNT: undefined,
      GIT_CONFIG_PARAMETERS: undefined,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_OBJECT_DIRECTORY: undefined,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
      GIT_NAMESPACE: undefined,
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      HOME: home,
    };
    const verifyCommit = (targetCwd: string, ref: string, operation: string) =>
      git
        .run({
          operation,
          command: "git",
          cwd: targetCwd,
          args: [...gitConfig, "--no-replace-objects", "rev-parse", "--verify", "--quiet", ref],
          env: gitEnv,
          allowNonZeroExit: true,
          maxOutputBytes: 128,
        })
        .pipe(
          Effect.flatMap((result) =>
            result.exitCode === 0 &&
            !result.stdoutTruncated &&
            !result.stdoutInvalidUtf8 &&
            result.stderr === "" &&
            result.stdout === `${row.baseCommit}\n`
              ? Effect.void
              : Effect.fail(mismatch),
          ),
        );

    yield* verifyCommit(
      project.value.workspaceRoot,
      `${row.baseCommit}^{commit}`,
      "OpenCodePrivateStartCheck.baseCommit",
    );
    const { cwd } = input;
    if (cwd !== null) {
      yield* verifyCommit(cwd, "HEAD^{commit}", "OpenCodePrivateStartCheck.head");
    }

    const roots = new Set([
      project.value.workspaceRoot,
      ...(cwd === null ? [] : [cwd]),
      ...project.value.trackedFolders.map((folder) => folder.path),
      ...input.folders,
    ]);
    const pending = [...roots];
    const visited = new Set<string>();
    let entriesLeft = 25_000;
    while (pending.length > 0) {
      const folder = pending.pop()!;
      const real = yield* fs.realPath(folder);
      const names = yield* fs.readDirectory(real);
      if (roots.has(folder) || names.includes(".git")) {
        const remote = yield* inspectOpenCodeProjectRemote(git, real, {
          requireRoot:
            folder === cwd || folder === project.value.workspaceRoot || names.includes(".git"),
        });
        if (
          remote.repo === undefined ||
          remote.host === undefined ||
          qualifyOpenCodePrivateRepo(remote.repo, remote.host) !== expectedRepo
        )
          return yield* mismatch;
      }
      if (visited.has(real)) continue;
      visited.add(real);
      entriesLeft -= names.length;
      if (entriesLeft < 0) return yield* checkFailed();
      for (const name of names) {
        if (name === ".git") continue;
        const child = path.join(real, name);
        if ((yield* fs.lstat(child)).type === "Directory") pending.push(child);
      }
    }
    yield* checkSwitch;
  }, privateStartBoundary);
});
