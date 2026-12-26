import { createMemoryHistory } from "@tanstack/react-router";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { setProjectLeadUnlocked } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { testWithCleanComposerDrafts as it } from "../../test/cleanComposerDrafts";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { environmentCatalog } from "~/connection/catalog";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentShell } from "~/state/shell";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  threadWithQuestion,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

type ThreadShellPatch = Partial<
  Pick<
    OrchestrationV2ThreadShell,
    | "delegatedFrom"
    | "lineage"
    | "createdBy"
    | "deletedAt"
    | "archivedAt"
    | "latestRunRequestedAt"
    | "latestRunStartedAt"
    | "latestRunCompletedAt"
  >
>;

const REMOTE_ENV_ID = EnvironmentId.make("remote-lead-env");

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

const threadPatches = vi.hoisted(() => new Map<string, ThreadShellPatch>());
const primaryShell = vi.hoisted(() => ({
  refresh: null as (() => Promise<void>) | null,
  sequence: 10,
  replacementLead: null as ThreadId | null,
}));
const scopeOverrides = vi.hoisted(() => new Map<string, boolean>());
const remoteScenario = vi.hoisted(() => ({
  environmentId: "remote-lead-env" as EnvironmentId,
  active: false,
  projects: [] as OrchestrationProjectShell[],
  threads: [] as ReturnType<typeof threadWithHistory>[],
  dispatched: [] as OrchestrationV2Command[],
  rejectError: null as string | null,
}));

vi.mock("../state/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/session")>();
  return {
    ...actual,
    readEnvironmentScope: ((
      environmentId: Parameters<typeof actual.readEnvironmentScope>[0],
      scope: Parameters<typeof actual.readEnvironmentScope>[1],
    ) =>
      scopeOverrides.has(environmentId)
        ? scopeOverrides.get(environmentId)!
        : actual.readEnvironmentScope(environmentId, scope)) as typeof actual.readEnvironmentScope,
  };
});

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [
    actual,
    baseSchemas,
    orchestrationV2,
    rpc,
    { fakeDriver },
    DateTime,
    Effect,
    Layer,
    Queue,
    Stream,
  ] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("@t3tools/contracts/baseSchemas"),
    import("@t3tools/contracts/orchestrationV2"),
    import("@t3tools/contracts/rpc"),
    import("../../test/fakeEnvironment"),
    import("effect/DateTime"),
    import("effect/Effect"),
    import("effect/Layer"),
    import("effect/Queue"),
    import("effect/Stream"),
  ]);
  const patchShell = (shell: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell => {
    const patch = threadPatches.get(shell.id);
    return patch ? { ...shell, ...patch } : shell;
  };
  const REMOTE_AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const remoteEnvId = baseSchemas.EnvironmentId.make(remoteScenario.environmentId);
  const makeRemoteShell = (
    thread: ReturnType<typeof threadWithHistory>,
  ): OrchestrationV2ThreadShell => {
    const modelSelection = thread.modelSelection ?? {
      instanceId: "codex" as never,
      model: "gpt-5.4",
    };
    const latest = thread.runs.at(-1);
    const base: OrchestrationV2ThreadShell = {
      id: thread.id,
      projectId: thread.projectId ?? baseSchemas.ProjectId.make("remote-pm-project"),
      title: thread.title,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: null,
      activeProviderThreadId: thread.providerThreads?.[0]?.id ?? null,
      lineage: {
        rootThreadId: thread.id,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      latestRunId: latest?.id ?? null,
      activeRunId: null,
      status: latest ? "completed" : "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: REMOTE_AT,
      hasActionableProposedPlan: false,
      itemCount: thread.items.length,
      visibleItemCount: thread.items.length,
      createdAt: REMOTE_AT,
      updatedAt: REMOTE_AT,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: REMOTE_AT,
      deletedAt: null,
    };
    return patchShell(base);
  };
  const makeRemoteProjection = (thread: ReturnType<typeof threadWithHistory>) => {
    const shell = makeRemoteShell(thread);
    return {
      thread: {
        id: shell.id,
        projectId: shell.projectId,
        title: shell.title,
        providerInstanceId: shell.providerInstanceId,
        modelSelection: shell.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        branch: shell.branch,
        worktreePath: shell.worktreePath,
        activeProviderThreadId: shell.activeProviderThreadId,
        lineage: shell.lineage,
        forkedFrom: shell.forkedFrom,
        createdBy: shell.createdBy,
        creationSource: shell.creationSource,
        createdAt: REMOTE_AT,
        updatedAt: REMOTE_AT,
        archivedAt: shell.archivedAt,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: REMOTE_AT,
        deletedAt: shell.deletedAt,
      },
      runs: [...thread.runs],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [...(thread.providerThreads ?? [])],
      providerTurns: [],
      runtimeRequests: [...(thread.runtimeRequests ?? [])],
      messages: [],
      plans: [],
      turnItems: [...thread.items],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: thread.items.map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: thread.id,
        sourceItemId: item.id,
        item,
      })),
      updatedAt: REMOTE_AT,
    };
  };
  const wrappedDriver: FakeDriver = {
    ...fakeDriver,
    connect: (entry) =>
      fakeDriver.connect(entry).pipe(
        Effect.flatMap((lease) => {
          if (entry.target.environmentId === remoteEnvId && remoteScenario.active) {
            return lease.session.initialConfig.pipe(
              Effect.map((baseConfig) => {
                const remoteConfig = {
                  ...baseConfig,
                  environment: {
                    ...baseConfig.environment,
                    environmentId: remoteEnvId,
                    label: "Remote PM host",
                  },
                };
                const baseClient = lease.session.client;
                const client = new Proxy(baseClient, {
                  get: (target, method, receiver) => {
                    const fn = Reflect.get(target, method, receiver) as (input: never) => unknown;
                    if (method === orchestrationV2.ORCHESTRATION_V2_WS_METHODS.subscribeShell) {
                      return () =>
                        Stream.concat(
                          Stream.fromIterable([
                            {
                              kind: "snapshot" as const,
                              snapshot: {
                                schemaVersion: 1,
                                snapshotSequence: 1,
                                projects: remoteScenario.projects,
                                threads: remoteScenario.threads.map(makeRemoteShell),
                                archivedThreads: [],
                              },
                            },
                            { kind: "synchronized" as const },
                          ]),
                          Stream.never,
                        );
                    }
                    if (method === orchestrationV2.ORCHESTRATION_V2_WS_METHODS.subscribeThread) {
                      return (input: { readonly threadId: ThreadId }) => {
                        const thread = remoteScenario.threads.find(
                          (candidate) => candidate.id === input.threadId,
                        );
                        if (!thread) return Stream.never;
                        return Stream.concat(
                          Stream.fromIterable([
                            {
                              kind: "snapshot" as const,
                              snapshotSequence: 1,
                              projection: makeRemoteProjection(thread),
                            },
                            { kind: "synchronized" as const },
                          ]),
                          Stream.never,
                        );
                      };
                    }
                    if (method === orchestrationV2.ORCHESTRATION_V2_WS_METHODS.getThreadFamily) {
                      return (input: { readonly threadId: ThreadId }) =>
                        Effect.succeed({
                          snapshotSequence: 1,
                          threads: remoteScenario.threads
                            .filter((thread) => thread.id === input.threadId)
                            .map(makeRemoteShell),
                        });
                    }
                    if (method === orchestrationV2.ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
                      return (command: OrchestrationV2Command) => {
                        if (remoteScenario.rejectError !== null) {
                          return Effect.fail(
                            new orchestrationV2.OrchestrationV2DispatchCommandError({
                              commandId: command.commandId,
                              commandType: command.type,
                              message: remoteScenario.rejectError,
                            }),
                          );
                        }
                        remoteScenario.dispatched.push(command);
                        return Effect.succeed({ sequence: remoteScenario.dispatched.length });
                      };
                    }
                    if (method === rpc.WS_METHODS.attachmentsCreateUploadUrl) {
                      return () =>
                        Effect.succeed({
                          attachmentId: "remote-upload-1",
                          relativeUrl: "/upload",
                          expiresAt: 0,
                        });
                    }
                    if (method === rpc.WS_METHODS.assetsCreateUrl) {
                      return () =>
                        Effect.succeed({
                          relativeUrl: "/remote-upload-1",
                          expiresAt: 0,
                        });
                    }
                    if (method === rpc.WS_METHODS.subscribeServerConfig) {
                      return () =>
                        Stream.concat(
                          Stream.fromIterable([
                            {
                              version: 1 as const,
                              type: "snapshot" as const,
                              config: remoteConfig,
                            },
                          ]),
                          Stream.never,
                        );
                    }
                    return fn;
                  },
                });
                return {
                  ...lease,
                  prepared: {
                    ...lease.prepared,
                    environmentId: remoteEnvId,
                    label: "Remote PM host",
                  },
                  session: {
                    ...lease.session,
                    initialConfig: Effect.succeed(remoteConfig),
                    subscribeServerConfig: () =>
                      Stream.concat(
                        Stream.fromIterable([
                          { version: 1 as const, type: "snapshot" as const, config: remoteConfig },
                        ]),
                        Stream.never,
                      ),
                    client: client as unknown as typeof lease.session.client,
                  },
                };
              }),
            );
          }
          const baseClient = lease.session.client;
          const client = new Proxy(baseClient, {
            get: (target, method, receiver) => {
              const fn = Reflect.get(target, method, receiver) as (input: never) => unknown;
              if (method === orchestrationV2.ORCHESTRATION_V2_WS_METHODS.subscribeShell) {
                return (input: never) => {
                  const mapItem = (
                    item: OrchestrationV2ShellStreamItem,
                  ): OrchestrationV2ShellStreamItem =>
                    item.kind === "snapshot"
                      ? {
                          ...item,
                          snapshot: {
                            ...item.snapshot,
                            projects: item.snapshot.projects.map((project) =>
                              primaryShell.replacementLead && project.leadThreadId
                                ? { ...project, leadThreadId: primaryShell.replacementLead }
                                : project,
                            ),
                            threads: item.snapshot.threads.map(patchShell),
                          },
                        }
                      : item.kind === "thread.updated"
                        ? { ...item, thread: patchShell(item.thread) }
                        : item;
                  const extra = Stream.callback<OrchestrationV2ShellStreamItem>((queue) =>
                    Effect.acquireRelease(
                      Effect.sync(() => {
                        primaryShell.refresh = async () => {
                          for await (const first of Stream.toAsyncIterable(
                            (fn(input) as Stream.Stream<OrchestrationV2ShellStreamItem>).pipe(
                              Stream.take(1),
                            ),
                          )) {
                            if (first.kind === "snapshot") {
                              primaryShell.sequence += 1;
                              const mapped = mapItem({
                                ...first,
                                snapshot: {
                                  ...first.snapshot,
                                  snapshotSequence: primaryShell.sequence,
                                },
                              });
                              Queue.offerUnsafe(queue, mapped);
                              Queue.offerUnsafe(queue, { kind: "synchronized" as const });
                            }
                            break;
                          }
                        };
                      }),
                      () =>
                        Effect.sync(() => {
                          primaryShell.refresh = null;
                        }),
                    ).pipe(Effect.asVoid),
                  );
                  return (fn(input) as Stream.Stream<OrchestrationV2ShellStreamItem>).pipe(
                    Stream.map(mapItem),
                    Stream.merge(extra),
                  );
                };
              }
              if (method === orchestrationV2.ORCHESTRATION_V2_WS_METHODS.subscribeThread) {
                return (input: never) =>
                  (fn(input) as Stream.Stream<OrchestrationV2ThreadStreamItem>).pipe(
                    Stream.map((item) =>
                      item.kind === "snapshot"
                        ? {
                            ...item,
                            projection: {
                              ...item.projection,
                              thread: {
                                ...item.projection.thread,
                                ...threadPatches.get(item.projection.thread.id),
                              },
                            },
                          }
                        : item,
                    ),
                  );
              }
              return fn;
            },
          });
          return Effect.succeed({
            ...lease,
            session: { ...lease.session, client: client as unknown as typeof lease.session.client },
          });
        }),
      ),
  };
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, wrappedDriver) };
});

const dictation = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    active: false,
    phase: "idle" as "idle" | "recording",
    submit: null as ((transcript: string) => void) | null,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setPhase: (phase: "idle" | "recording") => {
      state.phase = phase;
      for (const listener of listeners) listener();
    },
  };
  return state;
});

vi.mock("../speech/useEnvironmentSpeechInput", async (importOriginal) => {
  const [actual, React] = await Promise.all([
    importOriginal<typeof import("../speech/useEnvironmentSpeechInput")>(),
    import("react"),
  ]);
  return {
    ...actual,
    useEnvironmentSpeechInput: (...args: Parameters<typeof actual.useEnvironmentSpeechInput>) => {
      const speech = actual.useEnvironmentSpeechInput(...args);
      const mockPhase = React.useSyncExternalStore(
        dictation.subscribe,
        () => dictation.phase,
        () => dictation.phase,
      );
      const withPhase =
        mockPhase === "recording"
          ? {
              ...speech,
              state: { ...speech.state, phase: "recording" as const },
            }
          : speech;
      return dictation.active
        ? {
            ...withPhase,
            blocksSubmission: true,
            submitAfterDictation: (submit: (transcript: string) => void) => {
              dictation.submit = submit;
            },
          }
        : withPhase;
    },
  };
});

function makeProjectLeadScenario(
  holdCommand?: (command: OrchestrationV2Command) => boolean,
  workerTurns = 1,
  workerRunning = false,
) {
  const lead = { ...threadWithHistory("project-lead-chat", 1), title: "Server PM" };
  const baseWorker = threadWithHistory("project-lead-worker", workerTurns);
  const worker = workerRunning
    ? {
        ...baseWorker,
        runs: baseWorker.runs.map((run, index) =>
          index === baseWorker.runs.length - 1
            ? { ...run, status: "running" as const, completedAt: null }
            : run,
        ),
      }
    : baseWorker;
  const subagentWorker = threadWithHistory("project-lead-subagent", 1);
  const humanInPmProject = threadWithHistory("human-in-pm-project", 1);
  const schedulesHolder = {
    ...threadWithHistory("server-schedules-holder", 1),
    title: "Server schedules",
  };
  const unrelatedAgent = threadWithHistory("unrelated-agent-thread", 1);
  const ordinaryProject = { id: ProjectId.make("ordinary-project"), title: "No Lead" };
  const ordinary = { ...threadWithHistory("ordinary-thread", 1), projectId: ordinaryProject.id };

  threadPatches.clear();
  threadPatches.set(worker.id, {
    delegatedFrom: { environmentId: ENVIRONMENT_ID, threadId: lead.id, title: lead.title },
    createdBy: "agent",
  });
  threadPatches.set(subagentWorker.id, {
    lineage: {
      rootThreadId: lead.id,
      parentThreadId: lead.id,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
  });
  threadPatches.set(schedulesHolder.id, { createdBy: "agent" });
  threadPatches.set(unrelatedAgent.id, { createdBy: "agent" });

  const environment = installFakeEnvironment(
    [lead, worker, subagentWorker, humanInPmProject, schedulesHolder, unrelatedAgent, ordinary],
    {
      acceptCommands: true,
      leadThreadId: lead.id,
      ...(holdCommand ? { holdCommand } : {}),
      extraProjects: [ordinaryProject],
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    followUpBehavior: "queue",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const leadRef = scopeThreadRef(ENVIRONMENT_ID, lead.id);
  const workerRef = scopeThreadRef(ENVIRONMENT_ID, worker.id);

  return {
    lead,
    worker,
    subagentWorker,
    humanInPmProject,
    schedulesHolder,
    unrelatedAgent,
    ordinary,
    leadRef,
    workerRef,
    [Symbol.dispose]: () => {
      primaryShell.replacementLead = null;
      setProjectLeadUnlocked(scopedThreadKey(workerRef), false);
      useRightPanelStore.getState().close(workerRef);
      threadPatches.clear();
      environment[Symbol.dispose]();
    },
  };
}

async function refreshPrimaryShell() {
  if (!primaryShell.refresh) return;
  const targetSequence = primaryShell.sequence + 1;
  await primaryShell.refresh();
  await vi.waitFor(() => {
    const state = appAtomRegistry.get(environmentShell.stateValueAtom(ENVIRONMENT_ID));
    expect(Option.getOrUndefined(state.snapshot)?.snapshotSequence).toBeGreaterThanOrEqual(
      targetSequence,
    );
  });
}

it("routes locked and relocked worker sends to the PM and unlocked sends to the worker", async () => {
  using scenario = makeProjectLeadScenario();
  const { lead, worker, ordinary, leadRef, workerRef } = scenario;
  await refreshPrimaryShell();
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${worker.id}`] }),
  );
  useComposerDraftStore.getState().setPrompt(workerRef, "Restored worker draft");
  useComposerDraftStore.getState().setPrompt(leadRef, "Existing draft");
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${worker.id}.`)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(editor).toHaveTextContent("Restored worker draft");
  await userEvent.click(editor);
  await userEvent.keyboard("{Control>}a{/Control}Locked worker prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: lead.id,
        dispatchMode: { type: "queue_after_active" },
        text: expect.stringMatching(
          /^Re: \[.*\]\(.*project-lead-worker.*\)\nLocked worker prompt$/,
        ),
      }),
    ),
  );
  expect(
    dispatchedCommands().some(
      (command) => command.type === "message.dispatch" && command.threadId === worker.id,
    ),
  ).toBe(false);
  dictation.active = true;
  try {
    await userEvent.click(editor);
    await userEvent.keyboard("Locked dictated prompt{Enter}");
    await vi.waitFor(() => expect(dictation.submit).not.toBeNull());
    await act(() => dictation.submit?.("Locked dictated prompt"));
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: lead.id,
          dispatchMode: { type: "queue_after_active" },
          text: expect.stringMatching(
            /^Re: \[.*\]\(.*project-lead-worker.*\)\nLocked dictated prompt$/,
          ),
        }),
      ),
    );
  } finally {
    dictation.active = false;
    dictation.submit = null;
  }
  await page.getByRole("button", { name: "Message lead" }).click();
  await expect.element(editor).toHaveFocus();
  expect(useComposerDraftStore.getState().getComposerDraft(leadRef)?.prompt).toMatch(
    /^Existing draft\n\nRe: \[.*\]\(.*project-lead-worker.*\)\n$/,
  );
  await expect.element(page.getByRole("button", { name: "Message lead" })).not.toBeInTheDocument();
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: worker.id },
  });
  await page.getByRole("button", { name: "Send here anyway" }).click();
  await expect.element(editor).toBeVisible();
  await expect
    .element(
      page.getByText("Direct to this thread: typed and dictated messages go here with !direct."),
    )
    .toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("{Control>}a{/Control}Explicit worker prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: worker.id,
        text: "!direct Explicit worker prompt",
      }),
    ),
  );
  expect(useComposerDraftStore.getState().getComposerDraft(leadRef)?.prompt).toContain(
    "Existing draft",
  );
  const running = { ...worker.runs[0]!, status: "running" as const, completedAt: null };
  await act(() => emitThreadEvent(worker.id, { type: "run.updated", payload: running }));
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("Queued worker prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: worker.id,
        dispatchMode: { type: "queue_after_active" },
        text: "!direct Queued worker prompt",
      }),
    ),
  );
  dictation.active = true;
  try {
    await userEvent.click(editor);
    await userEvent.keyboard("Dictated worker prompt{Enter}");
    await vi.waitFor(() => expect(dictation.submit).not.toBeNull());
    await act(() => dictation.submit?.("Dictated worker prompt"));
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: worker.id,
          text: "!direct Dictated worker prompt",
        }),
      ),
    );
    dictation.submit = null;
    await userEvent.click(editor);
    await userEvent.keyboard("Detached dictation{Enter}");
    await vi.waitFor(() => expect(dictation.submit).not.toBeNull());
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: lead.id },
    });
    await act(() => dictation.submit?.("Detached dictation"));
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: worker.id,
          text: "!direct Detached dictation",
        }),
      ),
    );
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: worker.id },
    });
    dictation.submit = null;
    await userEvent.click(editor);
    await userEvent.keyboard("Relocked dictation{Enter}");
    await vi.waitFor(() => expect(dictation.submit).not.toBeNull());
    await page.getByRole("button", { name: "Back to lead" }).click();
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();
    await act(() => dictation.submit?.("Relocked dictation"));
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: lead.id,
          dispatchMode: { type: "queue_after_active" },
          text: expect.stringMatching(
            /^Re: \[.*\]\(.*project-lead-worker.*\)\nRelocked dictation$/,
          ),
        }),
      ),
    );
    expect(
      dispatchedCommands().some(
        (command) => command.type === "message.dispatch" && command.text === "Relocked dictation",
      ),
    ).toBe(false);

    await page.getByRole("button", { name: "Send here anyway" }).click();
    dictation.submit = null;
    await userEvent.click(editor);
    await userEvent.keyboard("Detached relocked dictation{Enter}");
    await vi.waitFor(() => expect(dictation.submit).not.toBeNull());
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: ordinary.id },
    });
    await act(() => setProjectLeadUnlocked(scopedThreadKey(workerRef), false));
    await act(() => dictation.submit?.("Detached relocked dictation"));
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: lead.id,
          dispatchMode: { type: "queue_after_active" },
          text: expect.stringMatching(
            /^Re: \[.*\]\(.*project-lead-worker.*\)\nDetached relocked dictation$/,
          ),
        }),
      ),
    );
  } finally {
    dictation.active = false;
    dictation.submit = null;
  }
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: worker.id },
  });
  await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();
  await expect.element(editor).toBeVisible();
  await page.getByRole("button", { name: "Message lead" }).click();
  await expect.element(editor).toHaveFocus();
  useComposerDraftStore.getState().setPrompt(leadRef, "Prompt to lead");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: lead.id,
        text: "Prompt to lead",
      }),
    ),
  );
});

it("shows LeadRunBanner only on delegated workers and keeps peers unbannered", async () => {
  using scenario = makeProjectLeadScenario();
  const { subagentWorker, humanInPmProject, schedulesHolder, unrelatedAgent, ordinary } = scenario;
  await refreshPrimaryShell();
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${subagentWorker.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");

  // Local subagent delegated by the PM also gets LeadRunBanner.
  await expect.element(page.getByText(`Answer 0 for ${subagentWorker.id}.`)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();
  await expect.element(editor).toBeVisible();

  // Human threads, schedules holder, and non-delegated agent threads in the PM project never get LeadRunBanner.
  for (const nonWorker of [humanInPmProject, schedulesHolder, unrelatedAgent]) {
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: nonWorker.id },
    });
    await expect.element(page.getByText(`Answer 0 for ${nonWorker.id}.`)).toBeVisible();
    await expect.element(editor).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Message lead" }))
      .not.toBeInTheDocument();
  }

  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: humanInPmProject.id },
  });
  await userEvent.click(editor);
  await userEvent.keyboard("Human peer prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: humanInPmProject.id,
        text: "Human peer prompt",
      }),
    ),
  );

  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: ordinary.id },
  });
  await expect.element(page.getByText(`Answer 0 for ${ordinary.id}.`)).toBeVisible();
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Message lead" })).not.toBeInTheDocument();
});

function acceptAttachmentUploads(hold?: {
  readonly promise: Promise<void>;
  readonly failFirst?: boolean;
}): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    if (hold) {
      const event = hold.failFirst ? "error" : "load";
      const gate = hold.promise;
      hold = undefined;
      void gate.then(() => {
        queueMicrotask(() => {
          this.dispatchEvent(new ProgressEvent(event));
          this.dispatchEvent(new ProgressEvent("loadend"));
        });
      });
      return;
    }
    queueMicrotask(() => {
      this.dispatchEvent(new ProgressEvent("load"));
      this.dispatchEvent(new ProgressEvent("loadend"));
    });
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

it("fails visibly when PM is missing or deleted, and honors explicit !direct while locked", async () => {
  const deletedLeadId = ThreadId.make("deleted-lead-chat");
  const orphanWorker = threadWithHistory("orphan-worker-chat", 1);

  threadPatches.clear();
  threadPatches.set(orphanWorker.id, {
    delegatedFrom: { environmentId: ENVIRONMENT_ID, threadId: deletedLeadId, title: "Deleted PM" },
    createdBy: "agent",
  });

  // Note: deletedLeadId is set as the default project's leadThreadId, but absent from fixtures.
  using _environment = installFakeEnvironment([orphanWorker], {
    acceptCommands: true,
    leadThreadId: deletedLeadId,
  });
  await refreshPrimaryShell();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    followUpBehavior: "queue",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const orphanRef = scopeThreadRef(ENVIRONMENT_ID, orphanWorker.id);
  using _cleanup = {
    [Symbol.dispose]: () => {
      setProjectLeadUnlocked(scopedThreadKey(orphanRef), false);
      threadPatches.clear();
    },
  };
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${orphanWorker.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  using _uploads = acceptAttachmentUploads();

  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText(`Answer 0 for ${orphanWorker.id}.`)).toBeVisible();

  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await userEvent.keyboard("Needs missing PM{Enter}");

  await expect
    .element(page.getByText("Lead thread is unavailable.", { exact: true }))
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        "Lead thread is unavailable. Send directly with !direct or unlock the thread.",
      ),
    )
    .toBeVisible();
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
  expect(useComposerDraftStore.getState().getComposerDraft(orphanRef)?.prompt).toContain(
    "Needs missing PM",
  );
  expect(useComposerDraftStore.getState().getComposerDraft(orphanRef)?.images).toHaveLength(1);

  await userEvent.click(editor);
  await userEvent.keyboard("{Control>}a{/Control}!direct Override to orphan{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: orphanWorker.id,
        text: "!direct Override to orphan",
      }),
    ),
  );

  await page.getByRole("button", { name: "Send here anyway" }).click();
  await userEvent.click(editor);
  await userEvent.keyboard("Unlocked orphan message{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: orphanWorker.id,
        text: "!direct Unlocked orphan message",
      }),
    ),
  );
});

it("honors !direct when replying to a worker response while locked", async () => {
  using scenario = makeProjectLeadScenario();
  const { lead, worker } = scenario;
  await refreshPrimaryShell();
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${worker.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect.element(page.getByText(`Answer 0 for ${worker.id}.`)).toBeVisible();
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("!direct Direct while locked{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: worker.id,
        text: expect.stringMatching(
          /^!direct \[.+?\]\(t3-context:\/\/[^)]+\) Direct while locked$/,
        ),
        context: expect.objectContaining({
          records: [expect.objectContaining({ kind: "response" })],
        }),
      }),
    ),
  );
  expect(
    dispatchedCommands().some(
      (command) => command.type === "message.dispatch" && command.threadId === lead.id,
    ),
  ).toBe(false);
});

it("fails visibly when cross-env PM lacks operate grant or delivery fails, and delivers when connected and granted", async () => {
  const remoteLead = { ...threadWithHistory("remote-pm-chat", 1), title: "Remote PM" };
  const remoteProjectId = ProjectId.make("remote-pm-project");
  const localWorker = threadWithHistory("cross-env-worker", 1);

  threadPatches.clear();
  threadPatches.set(localWorker.id, {
    delegatedFrom: {
      environmentId: REMOTE_ENV_ID,
      threadId: remoteLead.id,
      title: remoteLead.title,
    },
    createdBy: "agent",
  });
  remoteScenario.active = true;
  remoteScenario.projects = [
    {
      id: remoteProjectId,
      title: "Remote PM Project",
      workspaceRoot: "/workspace/remote",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      leadThreadId: remoteLead.id,
      createdAt: "2026-03-17T19:12:28.000Z",
      updatedAt: "2026-03-17T19:12:28.000Z",
    },
  ];
  remoteScenario.threads = [{ ...remoteLead, projectId: remoteProjectId }];
  remoteScenario.dispatched = [];
  remoteScenario.rejectError = null;
  scopeOverrides.clear();

  using _environment = installFakeEnvironment([localWorker], { acceptCommands: true });
  await refreshPrimaryShell();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    followUpBehavior: "queue",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new RelayConnectionRegistration({
      target: new RelayConnectionTarget({
        environmentId: REMOTE_ENV_ID,
        label: "Remote PM host",
      }),
    }),
  );
  const workerRef = scopeThreadRef(ENVIRONMENT_ID, localWorker.id);
  await using _cleanup = {
    [Symbol.asyncDispose]: async () => {
      scopeOverrides.clear();
      threadPatches.clear();
      remoteScenario.active = false;
      remoteScenario.projects = [];
      remoteScenario.threads = [];
      remoteScenario.dispatched = [];
      remoteScenario.rejectError = null;
      await runAtomCommand(appAtomRegistry, environmentCatalog.remove, REMOTE_ENV_ID);
    },
  };

  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${localWorker.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  using _uploads = acceptAttachmentUploads();

  await expect.element(page.getByText(`Answer 0 for ${localWorker.id}.`)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();

  // Missing operate grant on PM environment -> visible error, draft kept, never sent to worker.
  scopeOverrides.set(REMOTE_ENV_ID, false);
  await userEvent.keyboard("Check remote PM{Enter}");
  await expect.element(page.getByText(/cannot change threads/i)).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(workerRef)?.prompt).toContain(
    "Check remote PM",
  );
  expect(useComposerDraftStore.getState().getComposerDraft(workerRef)?.images).toHaveLength(1);
  expect(remoteScenario.dispatched).toHaveLength(0);
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);

  // Grant present, PM dispatch rejects -> visible error, draft kept.
  scopeOverrides.set(REMOTE_ENV_ID, true);
  remoteScenario.rejectError = "Remote PM failed";
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(/Remote PM failed/)).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(workerRef)?.prompt).toContain(
    "Check remote PM",
  );
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);

  // Grant present + connected + accepting -> delivered to remote PM.
  remoteScenario.rejectError = null;
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(remoteScenario.dispatched).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: remoteLead.id,
        text: expect.stringMatching(/^Re: \[.*\]\(.*cross-env-worker.*\)\nCheck remote PM$/),
      }),
    ),
  );
  await expect.element(page.getByText("Sent to Remote PM")).toBeVisible();
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
});

it("clears worker sending state when relocked back to lead during an in-flight upload", async () => {
  using scenario = makeProjectLeadScenario();
  const { lead, worker } = scenario;
  const runAt = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  threadPatches.set(worker.id, {
    ...threadPatches.get(worker.id),
    latestRunRequestedAt: runAt,
    latestRunStartedAt: runAt,
    latestRunCompletedAt: runAt,
  });
  await refreshPrimaryShell();
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${worker.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const uploadGate = Promise.withResolvers<void>();
  using _uploads = acceptAttachmentUploads({ promise: uploadGate.promise });

  await expect.element(page.getByText(`Answer 0 for ${worker.id}.`)).toBeVisible();
  await page.getByRole("button", { name: "Send here anyway" }).click();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await userEvent.keyboard("Upload while unlocked{Enter}");

  await expect.element(page.getByRole("button", { name: "Submitting message" })).toBeVisible();
  await page.getByRole("button", { name: "Back to lead" }).click();
  await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();

  uploadGate.resolve();

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: lead.id,
        text: expect.stringMatching(
          /^Re: \[.*\]\(.*project-lead-worker.*\)\nUpload while unlocked$/,
        ),
      }),
    ),
  );
  expect(
    dispatchedCommands().some(
      (command) => command.type === "message.dispatch" && command.threadId === worker.id,
    ),
  ).toBe(false);

  // Worker must not stay stuck in "sending" — spinner button must clear and follow-up must send.
  await expect
    .element(page.getByRole("button", { name: "Submitting message" }))
    .not.toBeInTheDocument();
  await userEvent.click(editor);
  await userEvent.keyboard("Follow-up after relock{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: lead.id,
        text: expect.stringMatching(
          /^Re: \[.*\]\(.*project-lead-worker.*\)\nFollow-up after relock$/,
        ),
      }),
    ),
  );
  expect(page.getByText("Still sending your previous message.").query()).toBeNull();
});

it.each(["worker", "lead"] as const)(
  "retries a failed upload to its original %s after unlocking",
  async (recipient) => {
    using scenario = makeProjectLeadScenario();
    await using _app = await renderWorker(scenario.worker.id);
    const transfer = Promise.withResolvers<void>();
    using _uploads = acceptAttachmentUploads({ promise: transfer.promise, failFirst: true });

    const unlock = page.getByRole("button", { name: "Send here anyway" });
    await expect.element(unlock).toBeVisible();
    if (recipient === "worker") await unlock.click();
    await pasteImage("retry.png");
    const editor = page.getByTestId("composer-editor");
    await userEvent.keyboard("Retry this screenshot{Enter}");
    await expect.element(editor).not.toHaveTextContent("Retry this screenshot");
    await userEvent.keyboard("Next draft");
    transfer.resolve();
    const failure = page.getByRole("dialog", { name: "Message not sent" });
    await expect.element(failure).toBeVisible();
    if (recipient === "lead") await unlock.click();
    await failure.getByRole("button", { name: "Retry", exact: true }).click();
    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual(
        [
          expect.objectContaining({
            threadId: scenario[recipient].id,
            text:
              recipient === "worker"
                ? "!direct Retry this screenshot"
                : expect.stringMatching(/^Re: .*\nRetry this screenshot$/),
            attachments: [expect.objectContaining({ id: "upload-1" })],
          }),
        ],
      ),
    );
    await expect.element(editor).toHaveTextContent("Next draft");
  },
);

vi.mock("./preview/PreviewPanel", () => ({
  PreviewPanel: ({
    onSendAnnotation,
  }: Parameters<typeof import("./preview/PreviewPanel").PreviewPanel>[0]) => (
    <button
      onClick={() =>
        onSendAnnotation?.(
          {
            id: "selected-region",
            pageUrl: "https://example.com",
            pageTitle: "Preview",
            comment: "Check this region",
            elements: [],
            regions: [],
            strokes: [],
            styleChanges: [],
            screenshot: null,
            createdAt: "2026-07-27T00:00:00.000Z",
          },
          null,
        )
      }
    >
      Send preview annotation
    </button>
  ),
}));

async function renderWorker(workerId: ThreadId) {
  await refreshPrimaryShell();
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${workerId}`] }),
  );
  await router.load();
  return render(<AppRoot router={router} />, { router: false });
}

async function pasteImage(name: string) {
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], name, { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name })).toBeVisible();
}

it.each([false, true])(
  "restores a locked worker send when its PM changes (retry: %s)",
  async (retry) => {
    using scenario = makeProjectLeadScenario();
    await using _app = await renderWorker(scenario.worker.id);
    const transfer = Promise.withResolvers<void>();
    using _uploads = acceptAttachmentUploads({ promise: transfer.promise, failFirst: retry });
    await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();
    await pasteImage("queued.png");
    await userEvent.keyboard("Check this upload{Enter}");
    await expect
      .element(page.getByTestId("composer-editor"))
      .not.toHaveTextContent("Check this upload");
    const failure = page.getByRole("dialog", { name: "Message not sent" });
    if (retry) {
      transfer.resolve();
      await expect.element(failure).toBeVisible();
    }
    primaryShell.replacementLead = scenario.humanInPmProject.id;
    await refreshPrimaryShell();
    if (retry) {
      await expect
        .element(page.getByRole("button", { name: "Message lead" }))
        .not.toBeInTheDocument();
      await failure.getByRole("button", { name: "Retry", exact: true }).click();
    } else {
      transfer.resolve();
    }
    await vi.waitFor(() =>
      expect(
        dispatchedCommands().some((command) => command.type === "message.dispatch") ||
          page.getByText(/Lead thread is unavailable/i).query() !== null,
      ).toBe(true),
    );
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual(
      [],
    );
    await expect.element(page.getByText(/Lead thread is unavailable/i)).toBeVisible();
    const draft = useComposerDraftStore.getState().getComposerDraft(scenario.workerRef);
    expect(draft?.prompt).toContain("Check this upload");
    expect(draft?.images.map((image) => image.name)).toEqual(["queued.png"]);
  },
);

it.each([false, true])(
  "merges rejected PM text and attachments into newer worker edits (draft full: %s)",
  async (full) => {
    using scenario = makeProjectLeadScenario((command) => command.type === "message.dispatch");
    await using _app = await renderWorker(scenario.worker.id);
    using _uploads = acceptAttachmentUploads();
    await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();
    await pasteImage("original.png");
    await userEvent.keyboard("Original message{Enter}");
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", threadId: scenario.lead.id }),
      ),
    );
    await pasteImage("new.png");
    await userEvent.keyboard("New draft");
    const store = useComposerDraftStore.getState();
    if (full) {
      store.addFiles(
        scenario.workerRef,
        Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) => ({
          type: "file",
          id: `file-${index}`,
          name: `file-${index}.txt`,
          mimeType: "text/plain",
          sizeBytes: 1,
          file: null,
        })),
      );
    }
    await rejectPendingCommand("PM rejected the send");
    await expect.element(page.getByText("PM rejected the send")).toBeVisible();
    if (full) {
      const recovery = page.getByRole("dialog", { name: "Failed to restore draft" });
      await expect.element(recovery).toBeVisible();
      expect(store.getComposerDraft(scenario.workerRef)?.prompt).not.toContain("Original message");
      store.removeFile(scenario.workerRef, "file-0");
      await recovery.getByRole("button", { name: "Retry" }).click();
      expect(store.getComposerDraft(scenario.workerRef)?.files).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 2,
      );
    }
    const draft = useComposerDraftStore.getState().getComposerDraft(scenario.workerRef);
    expect(draft?.images.map((image) => image.name)).toEqual(["new.png", "original.png"]);
    expect(draft?.prompt).toContain("Original message");
    expect(draft?.prompt).toContain("New draft");
  },
);

it("sends a preview annotation to the unlocked worker", async () => {
  using scenario = makeProjectLeadScenario();
  await using _app = await renderWorker(scenario.worker.id);
  await page.getByRole("button", { name: "Send here anyway" }).click();
  await page.getByTestId("composer-editor").click();
  await userEvent.keyboard("Check this preview");
  await act(() => useRightPanelStore.getState().openBrowser(scenario.workerRef, null));
  await page.getByRole("button", { name: "Send preview annotation" }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([
      expect.objectContaining({
        threadId: scenario.worker.id,
        text: expect.stringContaining("!direct"),
      }),
    ]),
  );
});

function addRecoveryNotice(workerId: ThreadId, title: string, onRetry?: () => void) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      timeout: 0,
      data: { threadRef: scopeThreadRef(ENVIRONMENT_ID, workerId), dismissible: false },
      actionProps: { children: "Retry", onClick: onRetry },
    }),
  );
}

async function addOtherWorkerNotices() {
  await act(() => {
    for (const id of ["worker-b", "worker-c", "worker-d"]) {
      addRecoveryNotice(ThreadId.make(id), "Failed to restore draft");
    }
  });
}

it("can scroll to the oldest of ten recovery notices on one worker", async () => {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  using scenario = makeProjectLeadScenario();
  await using _app = await renderWorker(scenario.worker.id);
  await page.viewport(1100, 500);
  const oldestRetry = vi.fn();
  await act(() => {
    toastManager.add({ type: "info", title: "Ordinary notification", timeout: 0 });
    for (let i = 0; i < 10; i++) {
      addRecoveryNotice(
        scenario.worker.id,
        `Recover draft ${i}`,
        i === 0 ? oldestRetry : undefined,
      );
    }
  });
  const newest = page.getByRole("dialog", { name: "Recover draft 9" });
  await newest.hover();
  await expect.element(newest).toHaveAttribute("data-expanded");
  const retry = page
    .getByRole("dialog", { name: "Recover draft 0" })
    .getByRole("button", { name: "Retry" });
  await expect.element(retry).not.toBeInViewport();
  await userEvent.wheel(newest, { delta: { y: 2000 } });
  await expect.element(retry).toBeInViewport({ ratio: 1 });
  await retry.click();
  expect(oldestRetry).toHaveBeenCalledOnce();
  await expect.element(page.getByText("Ordinary notification")).not.toBeVisible();
  await page.getByTestId("composer-editor").hover();
  await expect.element(newest).not.toHaveAttribute("data-expanded");
  await expect.element(page.getByText("Recover draft 6")).not.toBeVisible();
});

it.each(["Retry", "Edit"] as const)(
  "keeps failed upload %s usable after three other workers need recovery",
  async (action) => {
    using scenario = makeProjectLeadScenario();
    await using _app = await renderWorker(scenario.worker.id);
    const transfer = Promise.withResolvers<void>();
    using _uploads = acceptAttachmentUploads({ promise: transfer.promise, failFirst: true });
    await pasteImage("recover-upload.png");
    await userEvent.keyboard("Recover upload{Enter}");
    await expect
      .element(page.getByTestId("composer-editor"))
      .not.toHaveTextContent("Recover upload");
    transfer.resolve();
    const failure = page.getByRole("dialog", { name: "Message not sent" });
    await expect.element(failure).toBeVisible();
    await addOtherWorkerNotices();
    expect(failure.element()).not.toHaveAttribute("inert");
    const button = failure.getByRole("button", { name: action, exact: true });
    await button.click();
    if (action === "Retry") {
      await vi.waitFor(() =>
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: scenario.lead.id,
            attachments: [expect.objectContaining({ id: "upload-1" })],
          }),
        ),
      );
    } else {
      const draft = useComposerDraftStore.getState().getComposerDraft(scenario.workerRef);
      expect(draft?.prompt).toBe("Recover upload");
      expect(draft?.images.map((image) => image.name)).toEqual(["recover-upload.png"]);
    }
  },
);

it("keeps a rejected reply recoverable after three other workers need recovery", async () => {
  using scenario = makeProjectLeadScenario((command) => command.type === "message.dispatch", 2);
  await using _app = await renderWorker(scenario.worker.id);
  await expect.element(page.getByText(`Answer 1 for ${scenario.worker.id}.`)).toBeVisible();
  const replies = page.getByRole("button", { name: "Reply to this response" });
  const currentDraft = () => useComposerDraftStore.getState().getComposerDraft(scenario.workerRef);
  await replies.first().click();
  const first = currentDraft()?.replyTo?.contextId;
  expect(first).toBeTruthy();
  const editor = page.getByTestId("composer-editor");
  using _uploads = acceptAttachmentUploads();
  await pasteImage("rejected.png");
  await userEvent.keyboard("First reply{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        threadId: scenario.lead.id,
        context: expect.objectContaining({
          records: expect.arrayContaining([expect.objectContaining({ contextId: first })]),
        }),
      }),
    ),
  );
  await replies.last().click();
  const second = currentDraft()?.replyTo?.contextId;
  expect(second).toBeTruthy();
  expect(second).not.toBe(first);
  await editor.click();
  await userEvent.keyboard("Second reply");
  await rejectPendingCommand("PM rejected the first reply");
  await expect.element(page.getByText("PM rejected the first reply")).toBeVisible();
  expect(currentDraft()?.prompt).toContain("Second reply");
  expect(currentDraft()?.prompt).not.toContain("First reply");
  expect(currentDraft()?.replyTo?.contextId).toBe(second);
  const recovery = page.getByRole("dialog", { name: "Failed to restore draft" });
  await expect.element(recovery).toBeVisible();
  const retry = recovery.getByRole("button", { name: "Retry" });
  await retry.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(recovery).toBeVisible();
  await expect
    .element(recovery.getByRole("button", { name: "Dismiss notification" }))
    .not.toBeInTheDocument();
  await addOtherWorkerNotices();
  await expect.element(retry).toBeEnabled();
  await act(() => useComposerDraftStore.getState().clearComposerContent(scenario.workerRef));
  await retry.click();
  expect(currentDraft()?.prompt).toContain("First reply");
  expect(currentDraft()?.replyTo?.contextId).toBe(first);
  expect(currentDraft()?.images.map((image) => image.name)).toEqual(["rejected.png"]);
  await expect.element(recovery).not.toBeInTheDocument();
});

it("keeps only the composer stop button on a running PM-run worker thread", async () => {
  using scenario = makeProjectLeadScenario(undefined, 1, true);
  const { worker } = scenario;
  using _projection = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: worker.runs }),
  );
  await using _app = await renderWorker(worker.id);

  await expect.element(page.getByText("Run by Server PM")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Send here anyway" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();

  const composerStop = page.getByRole("button", { name: "Stop generation" });
  await expect.element(composerStop).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Stop", exact: true }))
    .not.toBeInTheDocument();
  expect(page.getByRole("button", { name: /stop/i }).elements()).toHaveLength(1);
  expect(composerStop.element().closest("[data-chat-composer-footer='true']")).not.toBeNull();

  await composerStop.click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.stop",
        threadId: worker.id,
      }),
    ),
  );
});

it.each(["expanded", "collapsed"] as const)(
  "keeps composer stop reachable and preserves a non-empty draft on a running PM-run worker (%s)",
  async (composerState) => {
    using scenario = makeProjectLeadScenario(undefined, 1, true);
    const { worker, workerRef } = scenario;
    const draftText = "Follow-up draft for PM";
    useComposerDraftStore.getState().setPrompt(workerRef, draftText);
    using _projection = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
      Effect.succeed({ runs: worker.runs }),
    );
    await refreshPrimaryShell();
    await page.viewport(
      composerState === "collapsed" ? 390 : 1400,
      composerState === "collapsed" ? 844 : 900,
    );
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${worker.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });

    await expect.element(page.getByText("Run by Server PM")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Send here anyway" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();

    if (composerState === "collapsed") {
      const editorElement = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
      if (editorElement) {
        await act(() => editorElement.blur());
      }
    }

    const expectedCollapsed = composerState === "collapsed" ? "true" : "false";
    await vi.waitFor(() =>
      expect(
        document.querySelector(`[data-chat-composer-mobile-collapsed="${expectedCollapsed}"]`),
      ).not.toBeNull(),
    );

    const composerStop = page.getByRole("button", { name: "Stop generation" });
    await expect.element(composerStop).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Stop", exact: true }))
      .not.toBeInTheDocument();
    expect(page.getByRole("button", { name: /stop/i }).elements()).toHaveLength(1);

    const runningSendButton =
      composerState === "expanded"
        ? page.getByRole("button", { name: "Queue message" })
        : page.getByRole("button", { name: "Send message" });
    await expect.element(runningSendButton).toBeVisible();
    let expectedDraftAfterStop = draftText;
    let expectedDispatchesBeforeStop = 0;
    if (composerState === "expanded") {
      expect(composerStop.element().closest("[data-chat-composer-footer='true']")).not.toBeNull();
      // Sending while running still dispatches through the existing PM-routed queue path.
      await runningSendButton.click();
      await vi.waitFor(() =>
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: scenario.lead.id,
            text: expect.stringMatching(new RegExp(`${draftText}$`)),
          }),
        ),
      );
      expect(dispatchedCommands().some((command) => command.type === "thread.stop")).toBe(false);
      expectedDispatchesBeforeStop = 1;
      expectedDraftAfterStop = "Keep draft across stop";
      await act(() =>
        useComposerDraftStore.getState().setPrompt(workerRef, expectedDraftAfterStop),
      );
    } else {
      expect(
        composerStop.element().closest("[data-chat-composer-collapsed-controls='true']"),
      ).not.toBeNull();
      await expect.element(runningSendButton).toBeDisabled();
    }

    await expect.element(composerStop).toBeVisible();
    await composerStop.click();
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "thread.stop",
          threadId: worker.id,
        }),
      ),
    );
    expect(
      dispatchedCommands().filter((command) => command.type === "message.dispatch"),
    ).toHaveLength(expectedDispatchesBeforeStop);
    expect(useComposerDraftStore.getState().getComposerDraft(workerRef)?.prompt).toBe(
      expectedDraftAfterStop,
    );
    if (composerState === "expanded") {
      await expect
        .element(page.getByTestId("composer-editor"))
        .toHaveTextContent(expectedDraftAfterStop);
    } else {
      await expect
        .element(page.getByRole("button", { name: "Expand composer" }))
        .toHaveTextContent(expectedDraftAfterStop);
    }

    // Once the stop lands, a deliberate Send immediately dispatches the preserved draft.
    const completed = {
      ...worker.runs[0]!,
      status: "completed" as const,
      completedAt: DateTime.makeUnsafe("2026-03-17T19:12:30.000Z"),
    };
    await act(() => emitThreadEvent(worker.id, { type: "run.updated", payload: completed }));
    await expect.element(page.getByRole("button", { name: /stop/i })).not.toBeInTheDocument();
    const idleSendButton =
      composerState === "expanded"
        ? page.getByRole("button", { name: "Submit message" })
        : page.getByRole("button", { name: "Send message" });
    await expect.element(idleSendButton).toBeEnabled();
    await idleSendButton.click();
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: scenario.lead.id,
          text: expect.stringMatching(new RegExp(`${expectedDraftAfterStop}$`)),
        }),
      ),
    );
  },
);

it("keeps a pending collapsed stop disabled when dictation opens the footer before interrupt lands", async () => {
  using scenario = makeProjectLeadScenario(undefined, 1, true);
  const { worker } = scenario;
  using _projection = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: worker.runs }),
  );
  await refreshPrimaryShell();
  await page.viewport(390, 844);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${worker.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  try {
    await expect.element(page.getByText("Run by Server PM")).toBeVisible();
    const editorElement = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
    if (editorElement) {
      await act(() => editorElement.blur());
    }
    await vi.waitFor(() =>
      expect(document.querySelector('[data-chat-composer-mobile-collapsed="true"]')).not.toBeNull(),
    );
    expect(document.querySelector('[data-chat-composer-footer="true"]')).toBeNull();

    const collapsedStop = page.getByRole("button", { name: "Stop generation" });
    await expect.element(collapsedStop).toBeVisible();
    await collapsedStop.click();
    await vi.waitFor(() =>
      expect(dispatchedCommands().filter((command) => command.type === "thread.stop")).toHaveLength(
        1,
      ),
    );
    await expect
      .element(page.getByRole("button", { name: "Stopping", exact: true }))
      .toBeDisabled();

    // Start dictation while the interrupt is still pending: footer mounts and keeps Stop disabled.
    await act(() => dictation.setPhase("recording"));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-chat-composer-footer="true"]')).not.toBeNull(),
    );
    const footerStopping = page.getByRole("button", { name: "Stopping", exact: true });
    await expect.element(footerStopping).toBeDisabled();
    expect(page.getByRole("button", { name: "Stop generation" }).query()).toBeNull();
    expect(footerStopping.elements()).toHaveLength(1);
    expect(footerStopping.element().closest('[data-chat-composer-footer="true"]')).not.toBeNull();
    expect(dispatchedCommands().filter((command) => command.type === "thread.stop")).toHaveLength(
      1,
    );

    // Ending dictation before the interrupt lands returns to the collapsed row, still pending.
    await act(() => dictation.setPhase("idle"));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-chat-composer-footer="true"]')).toBeNull(),
    );
    await expect
      .element(page.getByRole("button", { name: "Stopping", exact: true }))
      .toBeDisabled();
    expect(page.getByRole("button", { name: "Stop generation" }).query()).toBeNull();
  } finally {
    await act(() => dictation.setPhase("idle"));
  }
});

it("can interrupt a locked worker from its narrow pending answer controls", async () => {
  const question = "Which file should change?";
  using scenario = makeProjectLeadScenario(undefined, 1, true);
  const { worker } = scenario;
  using _projection = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ runs: worker.runs }),
  );
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  await using _app = await renderWorker(worker.id);
  await page.viewport(390, 844);

  await expect.element(page.getByText("Run by Server PM")).toBeVisible();
  const asking = threadWithQuestion(worker.id, question);
  await act(() =>
    emitThreadEvent(worker.id, { type: "turn-item.updated", payload: asking.items.at(-1)! }),
  );
  await act(() =>
    emitThreadEvent(worker.id, {
      type: "runtime-request.updated",
      payload: asking.runtimeRequests![0]!,
    }),
  );
  await expect.element(page.getByText(question).first()).toBeVisible();
  const stop = page.getByRole("button", { name: "Stop generation" });
  await expect.element(stop).toBeInViewport();
  await stop.click();
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.stop")).toEqual([
      expect.objectContaining({ threadId: worker.id }),
    ]),
  );
  const stopping = page.getByRole("button", { name: "Stopping" });
  await expect.element(stopping).toBeDisabled();
  try {
    await act(() => dictation.setPhase("recording"));
    await expect.element(stopping).toBeDisabled();
    expect(stopping.elements()).toHaveLength(1);
    expect(stopping.element().closest("[data-chat-composer-footer]")).not.toBeNull();
  } finally {
    await act(() => dictation.setPhase("idle"));
  }
});
