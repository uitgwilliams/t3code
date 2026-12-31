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
  OpenCodePrivateRefusalError,
  readOpenCodePrivateSwitch,
} from "./OpenCodePrivateAdmission.ts";
import { OpenCodePrivateAdmissionStore } from "./OpenCodePrivateAdmissionStore.ts";
import { inspectOpenCodeProjectRemote } from "./OpenCodeProjectRemote.ts";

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
      row.projectId !== input.projectId ||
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
    if (Option.isNone(project) || repo === undefined) return yield* mismatch;

    const { cwd } = input;
    if (cwd !== null) {
      const config = ["-c", "core.fsmonitor=false", "-c", "core.commitGraph=false"];
      const head = yield* git.run({
        operation: "OpenCodePrivateStartCheck.head",
        command: "git",
        cwd,
        args: [...config, "--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}"],
        env: {
          GIT_CONFIG: undefined,
          GIT_CONFIG_COUNT: undefined,
          GIT_CONFIG_PARAMETERS: undefined,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NAMESPACE: undefined,
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
          HOME: yield* HostProcess.HomeDirectory,
        },
        maxOutputBytes: 128,
      });
      if (
        head.exitCode !== 0 ||
        head.stdoutTruncated ||
        head.stderr !== "" ||
        head.stdout !== `${row.baseCommit}\n`
      )
        return yield* mismatch;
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
        if (remote.repo !== repo) return yield* mismatch;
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
