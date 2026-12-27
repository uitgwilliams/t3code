import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { threadOutboxRetryDelayMs, type QueuedThreadMessage } from "./thread-outbox-model";

type TestProject = { id: string; environmentId: string; leadThreadId: string };
type TestThread = { id: string; environmentId: string; [key: string]: unknown };

const state = vi.hoisted(() => ({
  draftText: "Keep this draft separate",
  projectLeads: null as unknown as Atom.Writable<ReadonlyArray<TestProject>>,
  cleanups: [] as Array<() => void>,
  delivery: null as {
    readonly drain: () => void;
    readonly dispose: () => void;
  } | null,
  start: vi.fn(),
  metadata: vi.fn(),
  runtime: vi.fn(),
  interaction: vi.fn(),
  prepare: vi.fn(),
  checkout: vi.fn(),
  removeStoredMessage: vi.fn(async () => {}),
  stored: new Map<MessageId, unknown>(),
  failWrite: false,
  shellSequence: 0,
  pendingTaskConfirm: vi.fn<(request: { onConfirm: () => void }) => void>(),
  // Delivery runs commands as Effects; tests steer them with the settled results the mocks return.
  command: (Effect: typeof import("effect/Effect"), settle: (input: unknown) => unknown) => ({
    label: "command",
    run: (_registry: unknown, input: unknown) =>
      Effect.promise(
        async () =>
          (await settle(input)) as
            | import("effect/reactivity").AsyncResult.Success<unknown>
            | import("effect/reactivity").AsyncResult.Failure<unknown, Error>,
      ).pipe(
        Effect.flatMap((result) =>
          result._tag === "Failure" ? Effect.failCause(result.cause) : Effect.succeed(result.value),
        ),
      ),
  }),
  modelUnavailable: vi.fn(() => false),
  familyPending: false,
  familyMount: vi.fn(() => () => {}),
  threadShells: null as unknown as Atom.Writable<ReadonlyArray<TestThread>>,
  manager: null as unknown as ReturnType<
    typeof import("./thread-outbox-manager").createThreadOutboxManager
  >,
  makeManager: null as unknown as () => ReturnType<
    typeof import("./thread-outbox-manager").createThreadOutboxManager
  >,
  thread: {
    environmentId: "secondary",
    id: "thread",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
  },
  config: {
    shellThreadFamilies: false,
    providers: [{ instanceId: "codex", driver: "codex", models: [] }],
    environment: { capabilities: {} },
  },
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: state.pendingTaskConfirm }));
vi.mock("./shell", () => ({ environmentShell: {} }));
vi.mock("./session", async () => {
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry } = await import("./atom-registry");
  // A session's state is reduced to whether it grants the operate scope.
  const sessionStateAtom = Atom.family((_id: string) => Atom.make(false).pipe(Atom.keepAlive));
  const sessionHasScope = (granted: boolean, scope: string) =>
    granted && scope === AuthOrchestrationOperateScope;
  return {
    environmentSession: { sessionStateAtom },
    sessionHasScope,
    readEnvironmentScope: (environmentId: string, scope: string) =>
      sessionHasScope(appAtomRegistry.get(sessionStateAtom(environmentId)), scope),
  };
});
vi.mock("./projects", async () => {
  const { Atom } = await import("effect/reactivity");
  state.projectLeads = Atom.make<ReadonlyArray<TestProject>>([]).pipe(Atom.keepAlive);
  return { environmentProjects: { projectsAtom: state.projectLeads } };
});
vi.mock("./workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceConnections: {
      environmentsAtom: Atom.make([{ environmentId: "secondary", connectionState: "connected" }]),
    },
  };
});
vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: { configValueAtom: Atom.family((_id: string) => Atom.make(state.config)) },
    environmentServerConfigsAtom: Atom.make(new Map([["secondary", state.config]])),
  };
});
vi.mock("./threads", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  state.threadShells = Atom.make<ReadonlyArray<TestThread>>([state.thread]).pipe(Atom.keepAlive);
  return {
    threadEnvironment: {
      snapshotAtom: () => Atom.make({ snapshotSequence: state.shellSequence }),
      startTurn: state.command(Effect, state.start),
      updateMetadata: state.command(Effect, state.metadata),
      setRuntimeMode: state.command(Effect, state.runtime),
      setInteractionMode: state.command(Effect, state.interaction),
    },
    environmentThreadShells: {
      threadShellsAtom: state.threadShells,
      threadShellAtom: (ref: { threadId: string; environmentId: string }) =>
        Atom.make((get) =>
          get(state.threadShells).find(
            (row) => row.environmentId === ref.environmentId && row.id === ref.threadId,
          ),
        ),
    },
    threadFamilies: {
      mount: state.familyMount,
      familyAtom: () =>
        Atom.make(state.familyPending ? AsyncResult.initial(true) : AsyncResult.success({})),
      refresh: vi.fn(),
    },
    environmentThreadDetails: { stateAtom: () => Atom.make(null) },
  };
});
vi.mock("./git", async () => ({
  gitEnvironment: {
    preparePullRequestThread: state.command(await import("effect/Effect"), state.checkout),
  },
}));
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("../lib/modelOptions", () => ({ isModelSelectionUnavailable: state.modelUnavailable }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../lib/attachmentUpload", () => ({ prepareTurnAttachments: state.prepare }));
vi.mock("./composer-attachment-uploads", () => ({ uploadComposerAttachmentShared: vi.fn() }));
vi.mock("./thread-outbox", async () => {
  const { createThreadOutboxManager } = await import("./thread-outbox-manager");
  const { decodeQueuedThreadMessage, encodeQueuedThreadMessage } =
    await import("./thread-outbox-model");
  const { appAtomRegistry } = await import("./atom-registry");
  state.makeManager = () =>
    createThreadOutboxManager({
      registry: appAtomRegistry,
      storage: {
        load: async () => ({
          messages: Array.from(state.stored.values(), decodeQueuedThreadMessage),
          errors: [],
        }),
        write: async (message) => {
          if (state.failWrite) throw new Error("Cannot write queued message");
          state.stored.set(message.messageId, encodeQueuedThreadMessage(message));
        },
        remove: async (message) => {
          await state.removeStoredMessage();
          state.stored.delete(message.messageId);
        },
      },
    });
  state.manager = state.makeManager();
  return {
    get threadOutboxManager() {
      return state.manager;
    },
    threadOutboxRevision: (id: MessageId) => state.manager.revisionOf(id),
    confirmThreadOutboxMessageQueued: (message: QueuedThreadMessage) =>
      state.manager.confirmQueued(message),
    updateThreadOutboxMessage: (message: QueuedThreadMessage, revision?: number) =>
      state.manager.update(message, revision),
  };
});
vi.mock("./use-thread-outbox", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await importOriginal<typeof import("./use-thread-outbox")>()),
    threadOutboxShellStatusesAtom: Atom.make(new Map([["secondary", "live"]])),
  };
});
vi.mock("./use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    composerDraftsAtom: Atom.make({}),
    removeDeliveredCloudQueuedMessage: async () => {},
    appendComposerDraftAttachments: vi.fn(),
    clearComposerDraft: vi.fn(),
    clearComposerDraftContent: vi.fn(),
    flushComposerDrafts: vi.fn(async () => {}),
    getComposerDraftSnapshot: vi.fn(() => ({ text: state.draftText, attachments: [] })),
    mergeComposerDraftContent: vi.fn(async (_key: string, input: { text: string }) => {
      state.draftText += `\n${input.text}`;
    }),
    replaceComposerDraftAttachments: vi.fn(),
    scheduleUnusedComposerAttachmentCleanup: vi.fn(),
    setFreshSessionPending: vi.fn(),
    undoComposerDraftMerge: vi.fn(),
    updateComposerDraftSettings: vi.fn(),
    waitForComposerDraftsLoaded: vi.fn(async () => {}),
  };
});

import { usePendingTaskListActions } from "../features/home/usePendingTaskListActions";
import { appAtomRegistry } from "./atom-registry";
import { threadComposerErrorsAtom } from "./thread-composer-error";
import { mergeComposerDraftContent, updateComposerDraftSettings } from "./use-composer-drafts";
import { buildPendingNewTasks } from "./pending-new-tasks-model";
import { pendingThreadCreationOutcomesAtom } from "./pending-thread-creation";
import { environmentSession } from "./session";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
  retryingQueuedMessageIdsAtom,
} from "./use-thread-outbox";

const sendingMessageIds = () => Object.keys(appAtomRegistry.get(dispatchingQueuedMessageIdsAtom));
import { createThreadOutboxDelivery } from "./threadOutboxDelivery";
import { workspaceConnections } from "./workspace";

const message = (overrides: Partial<QueuedThreadMessage> = {}): QueuedThreadMessage => ({
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
  commandId: CommandId.make("command"),
  messageId: MessageId.make("message"),
  text: "Keep this queued",
  attachments: [],
  createdAt: "2026-09-05T00:00:00.000Z",
  ...overrides,
});
const remaining = () =>
  Object.values(appAtomRegistry.get(state.manager.queuedMessagesByThreadKeyAtom)).flat();
const environments = workspaceConnections.environmentsAtom as unknown as Atom.Writable<
  ReadonlyArray<{ environmentId: string; connectionState: string }>
>;

/** Opens a queued task's Delete confirmation from the pending task list and returns its Delete action. */
function openDeleteConfirmation(queued: QueuedThreadMessage): () => void {
  const [task] = buildPendingNewTasks({
    queuedMessages: [queued],
    drafts: {},
    sendGate: {
      connectedEnvironmentIds: new Set(),
      operableEnvironmentIds: new Set(),
      shellStatuses: new Map(),
      retryingMessageIds: {},
      heldMessageIds: {},
    },
  });
  if (!task) throw new Error("Missing pending task");
  function PendingTaskActions() {
    usePendingTaskListActions(() => {}).confirmDeletePendingTask(task!);
    return null;
  }
  renderToStaticMarkup(createElement(PendingTaskActions));
  const confirmDeletion = state.pendingTaskConfirm.mock.lastCall?.[0].onConfirm;
  if (!confirmDeletion) throw new Error("Missing confirmation action");
  return confirmDeletion;
}

function setOperateGrant(environmentId: string, granted: boolean): void {
  // The mocked session atom holds the grant itself (see the ./session mock).
  const sessionAtom = environmentSession.sessionStateAtom(EnvironmentId.make(environmentId));
  appAtomRegistry.set(sessionAtom as unknown as Atom.Writable<boolean>, granted);
}

function runDrain() {
  const settled = Promise.withResolvers<void>();
  const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
    if (Object.keys(ids).length === 0) settled.resolve();
  });
  startDelivery();
  return settled.promise.finally(release);
}

/** Starts the service once per test; later calls run another drain pass. */
function startDelivery(): void {
  if (state.delivery !== null) {
    state.delivery.drain();
    return;
  }
  const delivery = createThreadOutboxDelivery();
  state.delivery = delivery;
  state.cleanups.push(() => {
    delivery.dispose();
    state.delivery = null;
  });
}

beforeEach(() => {
  setOperateGrant("primary", true);
  setOperateGrant("secondary", false);
  state.draftText = "Keep this draft separate";
  state.stored.clear();
  state.failWrite = false;
  state.shellSequence = 0;
  appAtomRegistry.set(state.projectLeads, []);
  state.config.shellThreadFamilies = false;
  state.modelUnavailable.mockReset().mockReturnValue(false);
  state.familyPending = false;
  state.familyMount.mockReset().mockReturnValue(() => {});
  appAtomRegistry.set(state.threadShells, [state.thread]);
  appAtomRegistry.set(state.manager.queuedMessagesByThreadKeyAtom, {});
  appAtomRegistry.set(dispatchingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
  for (const command of [
    state.start,
    state.metadata,
    state.runtime,
    state.interaction,
    state.checkout,
  ]) {
    command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  }
  state.start.mockResolvedValue(AsyncResult.success({}));
  state.prepare.mockReset().mockImplementation(({ attachments }) =>
    Effect.succeed({
      status: "ready",
      attachments: [],
      draftAttachments: attachments,
      pendingAttachmentIds: [],
    }),
  );
});

describe("queued PR checkout", () => {
  const queuedPullRequest = () =>
    message({
      threadId: ThreadId.make("new-pr-thread"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      creation: {
        projectId: ProjectId.make("project"),
        projectCwd: "/repo",
        workspaceMode: "worktree",
        branch: "fork/feature",
        worktreePath: null,
        pullRequestReference: "https://github.com/acme/repo/pull/123",
      },
    });
  const preparedCheckout = {
    branch: "pr-123",
    worktreePath: "/repo/.t3/worktrees/pr-123",
    isOnPullRequestHead: true,
  };

  it("waits for the provider's PR checkout and launches in that worktree", async () => {
    setOperateGrant("secondary", true);
    await state.manager.enqueue(queuedPullRequest());
    const started = Promise.withResolvers<void>();
    const checkout =
      Promise.withResolvers<AsyncResult.AsyncResult<typeof preparedCheckout, Error>>();
    state.checkout.mockImplementationOnce(() => {
      started.resolve();
      return checkout.promise;
    });
    const drained = runDrain();
    await started.promise;
    expect(state.start).not.toHaveBeenCalled();
    expect(state.checkout).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: { cwd: "/repo", reference: "https://github.com/acme/repo/pull/123", mode: "worktree" },
    });
    checkout.resolve(AsyncResult.success(preparedCheckout));
    await drained;
    expect(state.start).toHaveBeenCalledOnce();
    const bootstrap = state.start.mock.calls[0]?.[0].input.bootstrap;
    expect(bootstrap.createThread).toMatchObject({
      branch: "pr-123",
      worktreePath: preparedCheckout.worktreePath,
    });
    expect(bootstrap.prepareWorktree).toBeUndefined();
    expect(remaining()).toEqual([]);
  });

  it("keeps the PR source queued on a transport failure without starting the agent", async () => {
    setOperateGrant("secondary", true);
    const queued = queuedPullRequest();
    await state.manager.enqueue(queued);
    state.checkout.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))),
    );
    await runDrain();
    expect(state.start).not.toHaveBeenCalled();
    expect(remaining()).toEqual([queued]);
  });

  it("does not deliver a pending PR task deleted while checkout is running", async () => {
    const queued = queuedPullRequest();
    const connected = [{ environmentId: "secondary", connectionState: "connected" }];
    appAtomRegistry.set(environments, [
      { environmentId: "secondary", connectionState: "disconnected" },
    ]);
    state.cleanups.push(() => appAtomRegistry.set(environments, connected));
    setOperateGrant("secondary", true);
    await state.manager.enqueue(queued);
    const checkoutStarted = Promise.withResolvers<void>();
    const checkout =
      Promise.withResolvers<AsyncResult.AsyncResult<typeof preparedCheckout, Error>>();
    state.checkout.mockImplementationOnce(() => {
      checkoutStarted.resolve();
      return checkout.promise;
    });
    const removalStarted = Promise.withResolvers<void>();
    const removal = Promise.withResolvers<void>();
    state.removeStoredMessage.mockImplementationOnce(() => {
      removalStarted.resolve();
      return removal.promise;
    });
    const drained = runDrain();
    appAtomRegistry.set(environments, connected);
    await checkoutStarted.promise;
    openDeleteConfirmation(queued)();
    const removed = Promise.withResolvers<void>();
    const unsubscribe = appAtomRegistry.subscribe(editingQueuedMessageIdsAtom, (ids) => {
      if (!ids[queued.messageId]) removed.resolve();
    });
    await removalStarted.promise;
    checkout.resolve(AsyncResult.success(preparedCheckout));
    await drained;
    removal.resolve();
    await removed.promise.finally(unsubscribe);

    expect(remaining()).toEqual([]);
    const outcomes = appAtomRegistry.get(pendingThreadCreationOutcomesAtom);
    expect(
      Object.values(outcomes).find(({ message }) => message.messageId === queued.messageId)?.kind,
    ).toBeUndefined();
  });
});
afterEach(() => {
  state.cleanups.splice(0).forEach((cleanup) => cleanup());
});

describe("queued task operation access", () => {
  it("parks a connected read-only target, then delivers its unchanged queue after a grant", async () => {
    const queued = message();
    await state.manager.enqueue(queued);
    startDelivery();
    expect(state.start).not.toHaveBeenCalled();
    expect(state.prepare).not.toHaveBeenCalled();
    expect(remaining()).toEqual([queued]);
    setOperateGrant("secondary", true);
    await runDrain();
    expect(state.start).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });

  it("starts one delivery when mounting a thread family changes the rows mid-pass", async () => {
    setOperateGrant("secondary", true);
    state.config.shellThreadFamilies = true;
    const subAgentThread = { ...state.thread, id: "sub-agent" };
    // A cached family merges its rows into the shell list as soon as it is mounted.
    state.familyMount.mockImplementationOnce(() => {
      appAtomRegistry.set(state.threadShells, [state.thread, subAgentThread]);
      return () => {};
    });
    const queued = message({ threadId: ThreadId.make("sub-agent") });
    startDelivery();
    appAtomRegistry.set(editingQueuedMessageIdsAtom, { [queued.messageId]: true });
    await state.manager.enqueue(queued);
    const delivered = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length === 0) delivered.resolve();
    });
    // Ending the edit wakes the thread through a registry notification, the path on which the
    // mount's synchronous row change wakes it again while it is deciding.
    appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
    await delivered.promise.finally(release);
    expect(state.familyMount).toHaveBeenCalledOnce();
    // One fiber took the message: a second would have prepared it again.
    expect(state.prepare).toHaveBeenCalledOnce();
    expect(state.start).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });
});

describe("queued task launches", () => {
  const queuedTask = (creation: Partial<NonNullable<QueuedThreadMessage["creation"]>> = {}) =>
    message({
      threadId: ThreadId.make("new-thread"),
      text: "My dictated idea",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      creation: {
        projectId: ProjectId.make("project"),
        projectCwd: "/repo",
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
        ...creation,
      },
    });

  it("deletes an unsent task when the host reconnects while confirmation is open", async () => {
    const queued = queuedTask();
    const environment = {
      environmentId: queued.environmentId,
      connectionState: "connected",
    } as const;
    appAtomRegistry.set(environments, [{ ...environment, connectionState: "reconnecting" }]);
    state.cleanups.push(() => appAtomRegistry.set(environments, [environment]));
    setOperateGrant("secondary", true);
    await state.manager.enqueue(queued);
    const confirm = openDeleteConfirmation(queued);

    // A second queued message lets us wait for the real delivery drain even if the task is held.
    await state.manager.enqueue(
      message({
        messageId: MessageId.make("control"),
        commandId: CommandId.make("control"),
      }),
    );
    startDelivery();
    const drained = runDrain();
    appAtomRegistry.set(environments, [environment]);
    await drained;

    const deleted = Promise.withResolvers<void>();
    const unsubscribe = appAtomRegistry.subscribe(
      state.manager.queuedMessagesByThreadKeyAtom,
      () => {
        if (!remaining().includes(queued)) deleted.resolve();
      },
      { immediate: true },
    );
    confirm();
    await deleted.promise.finally(unsubscribe);

    expect(
      appAtomRegistry.get(pendingThreadCreationOutcomesAtom)["secondary:new-thread"]?.kind,
    ).toBeUndefined();
  });

  /** The server creates the thread, but the launch reply is lost; the thread then shows up. */
  async function loseLaunchReply(queued: QueuedThreadMessage, edit?: string): Promise<void> {
    setOperateGrant("secondary", true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.cleanups.push(() => vi.useRealTimers());
    await state.manager.enqueue(queued);
    state.start.mockImplementationOnce(async () => {
      if (edit !== undefined) await state.manager.update({ ...queued, text: edit });
      return AsyncResult.failure(Cause.fail(new Error("Socket is not connected")));
    });
    await runDrain();
    expect(remaining()).toHaveLength(1);
    appAtomRegistry.set(state.threadShells, [state.thread, { ...state.thread, id: "new-thread" }]);
  }

  async function fireRetry(): Promise<void> {
    const settled = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length === 0) settled.resolve();
    });
    vi.advanceTimersByTime(threadOutboxRetryDelayMs(1));
    await settled.promise.finally(release);
  }

  it("resends an unedited launch instead of handing its text back", async () => {
    await loseLaunchReply(queuedTask());
    await fireRetry();

    expect(state.draftText).toBe("Keep this draft separate");
    // The resend reuses the launch's command and message ids, so the server replays it.
    const [first, resent] = state.start.mock.calls.map(([call]) => call.input);
    expect(state.start).toHaveBeenCalledTimes(2);
    expect(resent.commandId).toBe(first.commandId);
    expect(resent.message.messageId).toBe(first.message.messageId);
    expect(remaining()).toEqual([]);
  });

  it("hands back a task edited while its launch was in flight", async () => {
    await loseLaunchReply(queuedTask(), "Edited idea");
    await fireRetry();

    expect(state.draftText).toBe("Keep this draft separate\nEdited idea");
    expect(state.start).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });
});

describe("compaction before a queued send", () => {
  const compactTurn = {
    commandId: "command:compact",
    message: {
      messageId: "message:compact",
      role: "user",
      text: "/compact",
      attachments: [],
      idleCompaction: "onReturn",
    },
    dispatchMode: "queue",
  };

  it("queues /compact ahead of the message and resends the same /compact on a retry", async () => {
    setOperateGrant("secondary", true);
    const queued = message({ compactBeforeSend: true, dispatchMode: "queue" });
    await state.manager.enqueue(queued);
    state.start
      .mockResolvedValueOnce(AsyncResult.success({}))
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))));
    await runDrain();
    expect(remaining()).toEqual([queued]);

    // A restarted app delivers the persisted message again.
    state.cleanups.splice(0).forEach((cleanup) => cleanup());
    await runDrain();
    expect(state.start.mock.calls.map(([call]) => call.input)).toEqual([
      expect.objectContaining(compactTurn),
      expect.objectContaining({ commandId: "command", dispatchMode: "queue" }),
      expect.objectContaining(compactTurn),
      expect.objectContaining({ commandId: "command", dispatchMode: "queue" }),
    ]);
    expect(remaining()).toEqual([]);
  });
});

describe("queued delivery timing", () => {
  /** Runs `change`, then resolves once the delivery it starts has settled. */
  async function deliveryAfter(change: () => void): Promise<void> {
    const started = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length > 0) started.resolve();
      else settled.resolve();
    });
    change();
    await started.promise;
    await settled.promise.finally(release);
  }

  it("starts a thread's next message only after its interrupted send has finished", async () => {
    setOperateGrant("secondary", true);
    const firstStarted = Promise.withResolvers<void>();
    const finishFirst = Promise.withResolvers<AsyncResult.AsyncResult<object, never>>();
    state.start.mockImplementationOnce(async () => {
      firstStarted.resolve();
      return finishFirst.promise;
    });
    const first = message();
    await state.manager.enqueue(first);
    startDelivery();
    await firstStarted.promise;
    // The queue empties under the running send, then the thread gets its next message.
    await state.manager.remove(first);
    const allDelivered = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () => {
      if (remaining().length === 0) allDelivered.resolve();
    });
    await state.manager.enqueue(
      message({ messageId: MessageId.make("next"), commandId: CommandId.make("next-command") }),
    );
    // The next message waits; only the interrupted send is still marked as sending.
    expect(sendingMessageIds()).toEqual(["message"]);
    expect(state.start).toHaveBeenCalledOnce();
    finishFirst.resolve(AsyncResult.success({}));
    await allDelivered.promise.finally(release);
    expect(state.start).toHaveBeenCalledTimes(2);
  });

  it("sends another thread's message while one thread's send is still running", async () => {
    setOperateGrant("secondary", true);
    const other = { ...state.thread, id: "other" };
    appAtomRegistry.set(state.threadShells, [state.thread, other]);
    const slowStarted = Promise.withResolvers<void>();
    const finishSlow = Promise.withResolvers<AsyncResult.AsyncResult<object, never>>();
    state.start.mockImplementation(async ({ input }: { input: { threadId: string } }) => {
      if (input.threadId !== "thread") return AsyncResult.success({});
      slowStarted.resolve();
      return finishSlow.promise;
    });
    /** Resolves once only these message ids are still queued. */
    const queuedBecomes = (ids: ReadonlyArray<string>) => {
      const reached = Promise.withResolvers<void>();
      const release = appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () => {
        if (
          remaining()
            .map((queued) => queued.messageId)
            .join() === ids.join()
        ) {
          reached.resolve();
        }
      });
      return reached.promise.finally(release);
    };
    await state.manager.enqueue(message());
    startDelivery();
    await slowStarted.promise;
    const otherDelivered = queuedBecomes(["message"]);
    await state.manager.enqueue(
      message({
        threadId: ThreadId.make("other"),
        messageId: MessageId.make("other-message"),
        commandId: CommandId.make("other-command"),
      }),
    );
    await otherDelivered;
    const allDelivered = queuedBecomes([]);
    finishSlow.resolve(AsyncResult.success({}));
    await allDelivered;
    expect(state.start).toHaveBeenCalledTimes(2);
  });

  it("sends at once when its environment reconnects instead of waiting out the backoff", async () => {
    setOperateGrant("secondary", true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.cleanups.push(() => vi.useRealTimers());
    const connected = [{ environmentId: "secondary", connectionState: "connected" }];
    state.cleanups.push(() => appAtomRegistry.set(environments, connected));
    await state.manager.enqueue(message());
    state.start.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))),
    );
    await runDrain();
    expect(state.start).toHaveBeenCalledOnce();

    appAtomRegistry.set(environments, [
      { environmentId: "secondary", connectionState: "disconnected" },
    ]);
    await deliveryAfter(() => appAtomRegistry.set(environments, connected));
    expect(state.start).toHaveBeenCalledTimes(2);
    expect(remaining()).toEqual([]);
  });
});

describe("permission modes in the outbox", () => {
  beforeEach(() => {
    setOperateGrant("secondary", true);
    appAtomRegistry.set(threadComposerErrorsAtom, {});
    appAtomRegistry.set(state.threadShells, [
      { ...state.thread, runtimeMode: "approval-required" },
    ]);
  });

  it.each([
    { name: "no pick", fields: {} },
    { name: "legacy raise", fields: { runtimeMode: "full-access" } },
    {
      name: "goal command",
      fields: {
        restoreToDraft: false,
        runtimeMode: "full-access",
        interactionMode: "plan",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "old-model" },
      },
    },
  ] as const)("uses the thread mode for $name", async ({ fields }) => {
    await state.manager.enqueue(message(fields));
    await runDrain();
    expect(state.runtime).not.toHaveBeenCalled();
    expect(state.interaction).not.toHaveBeenCalled();
    expect(state.start).toHaveBeenCalledOnce();
    expect(state.start.mock.calls[0]?.[0].input.runtimeMode).toBe("approval-required");
    if ("restoreToDraft" in fields) {
      expect(state.start.mock.calls[0]?.[0].input).not.toHaveProperty("modelSelection");
    }
    expect(remaining()).toEqual([]);
  });

  it("restores a stale permission pick with its message before sending", async () => {
    await state.manager.enqueue(
      message({ runtimeMode: "full-access", expectedRuntimeMode: "auto" }),
    );
    await runDrain();
    expect(state.runtime).not.toHaveBeenCalled();
    expect(state.start).not.toHaveBeenCalled();
    expect(state.draftText).toContain("Keep this queued");
    expect(updateComposerDraftSettings).toHaveBeenCalledWith("secondary:thread", {
      runtimeMode: "full-access",
    });
    expect(appAtomRegistry.get(threadComposerErrorsAtom)["secondary:thread"]?.message).toMatch(
      /thread permissions changed after queueing/i,
    );
    expect(remaining()).toEqual([]);
  });

  it("delivers two picks captured at the same initial mode", async () => {
    const settings = {
      runtimeMode: "full-access",
      expectedRuntimeMode: "approval-required",
    } as const;
    const first = message(settings);
    const second = message({
      ...settings,
      messageId: MessageId.make("second"),
      commandId: CommandId.make("second"),
    });
    await state.manager.enqueue(first);
    await runDrain();
    expect(state.runtime).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining(settings) }),
    );
    appAtomRegistry.set(state.threadShells, [state.thread]);
    await state.manager.enqueue(second);
    await runDrain();
    expect(state.runtime).toHaveBeenCalledOnce();
    expect(state.start).toHaveBeenCalledTimes(2);
    expect(remaining()).toEqual([]);
  });

  it.each([false, true])(
    "delivers chained picks in order only if the mode was not lowered (%s)",
    async (lowered) => {
      const first = message({
        text: "First pick",
        runtimeMode: "auto",
        expectedRuntimeMode: "auto-accept-edits",
      });
      const second = message({
        text: "Second pick",
        runtimeMode: "full-access",
        expectedRuntimeMode: "auto",
        messageId: MessageId.make("second"),
        commandId: CommandId.make("second-command"),
      });
      if (!lowered)
        appAtomRegistry.set(state.threadShells, [
          { ...state.thread, runtimeMode: "auto-accept-edits" },
        ]);
      const actions: string[] = [];
      state.runtime.mockImplementation(async ({ input }) => {
        actions.push(input.runtimeMode);
        return AsyncResult.success({ sequence: actions.length });
      });
      state.start.mockImplementation(async ({ input }) => {
        actions.push(input.message.text);
        return AsyncResult.success({});
      });
      await state.manager.enqueue(first);
      await state.manager.enqueue(second);
      const emptied = Promise.withResolvers<void>();
      const release = appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () => {
        if (remaining().length === 0) emptied.resolve();
      });
      const waitingForShell = Promise.withResolvers<void>();
      const releaseRetry = appAtomRegistry.subscribe(retryingQueuedMessageIdsAtom, (ids) => {
        if (ids[second.messageId]) waitingForShell.resolve();
      });
      startDelivery();
      if (!lowered) {
        await Promise.race([waitingForShell.promise, emptied.promise]);
        expect(actions).toEqual(["auto", "First pick"]);
        expect(remaining()).toEqual([second]);
        const connected = appAtomRegistry.get(environments);
        appAtomRegistry.set(environments, [
          { environmentId: first.environmentId, connectionState: "disconnected" },
        ]);
        state.shellSequence = 1;
        appAtomRegistry.set(state.threadShells, [{ ...state.thread, runtimeMode: "auto" }]);
        appAtomRegistry.set(environments, connected);
      }
      releaseRetry();
      await emptied.promise.finally(release);
      expect(actions).toEqual(lowered ? [] : ["auto", "First pick", "full-access", "Second pick"]);
      expect(state.draftText).toBe(
        lowered ? "Keep this draft separate\nFirst pick\nSecond pick" : "Keep this draft separate",
      );
    },
  );

  function whenEmpty() {
    const emptied = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () => {
      if (remaining().length === 0) emptied.resolve();
    });
    return emptied.promise.finally(release);
  }

  it.each(["queued together", "picked after the queue emptied"])(
    "lowers permissions for B and C while the shell lags (%s)",
    async (timing) => {
      let serverMode = "approval-required";
      const actions: string[] = [];
      state.runtime.mockImplementation(async ({ input }) => {
        serverMode = input.runtimeMode;
        actions.push(serverMode);
        return AsyncResult.success({ sequence: actions.length });
      });
      state.start.mockImplementation(async ({ input }) => {
        actions.push(`${input.message.text} at ${serverMode}`);
        return AsyncResult.success({});
      });
      await state.manager.enqueue(
        message({
          text: "A",
          runtimeMode: "full-access",
          expectedRuntimeMode: "approval-required",
        }),
      );
      const afterDrain = timing === "picked after the queue emptied";
      if (afterDrain) {
        await runDrain();
        expect(remaining()).toEqual([]);
      }
      const second = message({
        text: "B",
        messageId: MessageId.make("second"),
        commandId: CommandId.make("second-command"),
        runtimeMode: "approval-required",
        expectedRuntimeMode: afterDrain ? "approval-required" : "full-access",
      });
      const waiting = Promise.withResolvers<void>();
      const release = appAtomRegistry.subscribe(retryingQueuedMessageIdsAtom, (ids) => {
        if (ids[second.messageId]) waiting.resolve();
      });
      await state.manager.enqueue(second);
      const emptied = whenEmpty();
      await state.manager.enqueue(
        message({
          text: "C",
          messageId: MessageId.make("third"),
          commandId: CommandId.make("third-command"),
        }),
      );
      startDelivery();
      await Promise.race([waiting.promise, emptied]).finally(release);
      const connected = appAtomRegistry.get(environments);
      appAtomRegistry.set(environments, [
        { environmentId: "secondary", connectionState: "disconnected" },
      ]);
      state.shellSequence = 1;
      appAtomRegistry.set(state.threadShells, [state.thread]);
      appAtomRegistry.set(environments, connected);
      await emptied;
      expect(actions).toEqual([
        "full-access",
        "A at full-access",
        "approval-required",
        "B at approval-required",
        "C at approval-required",
      ]);
    },
  );

  it("uses a shell that catches up during the next raise instead of restoring the draft", async () => {
    await state.manager.enqueue(
      message({ runtimeMode: "auto", expectedRuntimeMode: "approval-required" }),
    );
    await state.manager.enqueue(
      message({
        messageId: MessageId.make("second"),
        commandId: CommandId.make("second-command"),
        runtimeMode: "full-access",
        expectedRuntimeMode: "auto",
      }),
    );
    state.runtime.mockResolvedValueOnce(AsyncResult.success({ sequence: 1 }));
    const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (!ids[MessageId.make("second")]) return;
      state.shellSequence = 1;
      appAtomRegistry.set(state.threadShells, [{ ...state.thread, runtimeMode: "auto" }]);
    });
    const emptied = whenEmpty();
    startDelivery();
    await emptied.finally(release);
    expect(state.draftText).toBe("Keep this draft separate");
    expect(state.start.mock.calls.map(([{ input }]) => input.message.messageId)).toEqual([
      "message",
      "second",
    ]);
  });

  it("keeps an attachment upload saved after queue confirmation while consuming a pick", async () => {
    const queued = message({
      runtimeMode: "approval-required",
      expectedRuntimeMode: "approval-required",
      attachments: [
        {
          id: "image",
          type: "image",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 1,
          fileUri: "file:///image.png",
          previewUri: "file:///image.png",
        },
      ],
    });
    await state.manager.enqueue(queued);
    const confirm = state.manager.confirmQueued;
    using _confirm = vi
      .spyOn(state.manager, "confirmQueued")
      .mockImplementationOnce(async (entry) => {
        const confirmed = await confirm(entry);
        await state.manager.modify(entry.messageId, (current) => ({
          ...current,
          attachments: current.attachments.map((attachment) => ({
            ...attachment,
            uploadedAttachmentId: "uploaded",
            uploadEnvironmentId: entry.environmentId,
          })),
        }));
        return confirmed;
      });
    const emptied = whenEmpty();
    startDelivery();
    await emptied;
    expect(state.prepare.mock.calls[0]?.[0].attachments[0]).toMatchObject({
      uploadedAttachmentId: "uploaded",
    });
    expect(state.start).toHaveBeenCalledOnce();
  });

  it("retries a lost message reply from disk without reapplying the accepted pick", async () => {
    const queued = message({
      runtimeMode: "full-access",
      expectedRuntimeMode: "approval-required",
    });
    await state.manager.enqueue(queued);
    state.start.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))),
    );
    await runDrain();
    expect(remaining()).toHaveLength(1);

    state.cleanups.splice(0).forEach((cleanup) => cleanup());
    appAtomRegistry.set(state.threadShells, [{ ...state.thread, runtimeMode: "auto" }]);
    state.manager = state.makeManager();
    expect(await state.manager.load()).toBe(true);
    await runDrain();
    expect(
      state.start.mock.calls.map(([{ input }]) => [
        input.commandId,
        input.message.messageId,
        input.runtimeMode,
      ]),
    ).toEqual([
      [queued.commandId, queued.messageId, "full-access"],
      [queued.commandId, queued.messageId, "auto"],
    ]);
    expect(state.runtime).toHaveBeenCalledOnce();
    expect(state.draftText).toBe("Keep this draft separate");
    expect(remaining()).toEqual([]);
  });

  it("leaves the message queued if saving an accepted pick fails", async () => {
    const queued = message({
      runtimeMode: "full-access",
      expectedRuntimeMode: "approval-required",
    });
    await state.manager.enqueue(queued);
    state.failWrite = true;
    const saved = state.stored.get(queued.messageId);
    await runDrain();
    expect(state.runtime).toHaveBeenCalledOnce();
    expect(state.start).not.toHaveBeenCalled();
    expect(state.stored.get(queued.messageId)).toEqual(saved);
    expect(remaining()).toEqual([queued]);
    expect(state.draftText).toBe("Keep this draft separate");
  });

  it("allows a legacy entry to lower the thread mode", async () => {
    appAtomRegistry.set(state.threadShells, [state.thread]);
    await state.manager.enqueue(message({ runtimeMode: "approval-required" }));
    await runDrain();
    expect(state.runtime).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ runtimeMode: "approval-required" }),
      }),
    );
    expect(state.start).toHaveBeenCalledOnce();
  });
});

describe("queued worker messages", () => {
  const lead = {
    ...state.thread,
    projectId: "project",
    title: "Build PM",
    archivedAt: null,
    deletedAt: null,
  };
  const worker = {
    ...lead,
    id: "worker",
    title: "Investigate",
    delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
  };
  const queued = message({
    text: "Re: worker\nUpdate",
    attachments: [
      {
        id: "update",
        type: "image",
        name: "update.png",
        mimeType: "image/png",
        sizeBytes: 1,
        dataUrl: "data:image/png;base64,AA==",
        previewUri: "data:image/png;base64,AA==",
      },
    ],
    workerDraft: { threadId: ThreadId.make(worker.id), text: "Update" },
  });
  const project = { id: lead.projectId, environmentId: lead.environmentId, leadThreadId: lead.id };

  beforeEach(async () => {
    setOperateGrant("secondary", true);
    appAtomRegistry.set(threadComposerErrorsAtom, {});
    appAtomRegistry.set(state.projectLeads, [project]);
    appAtomRegistry.set(state.threadShells, [lead, worker]);
    await state.manager.enqueue(queued);
  });

  function expectWorkerRecovery() {
    expect(state.start).not.toHaveBeenCalled();
    expect(remaining()).toEqual([]);
    expect(state.draftText).toBe("Keep this draft separate\nUpdate");
    expect(mergeComposerDraftContent).toHaveBeenCalledWith(
      "secondary:worker",
      expect.objectContaining({ text: "Update", attachments: queued.attachments }),
    );
    expect(appAtomRegistry.get(threadComposerErrorsAtom)["secondary:worker"]?.message).toMatch(
      /lead thread is unavailable/i,
    );
  }

  it("restores the worker draft when its PM is reassigned during attachment preparation", async () => {
    state.prepare.mockImplementationOnce(({ attachments }) =>
      Effect.sync(() => {
        appAtomRegistry.set(state.projectLeads, [{ ...project, leadThreadId: "replacement" }]);
        return {
          status: "ready",
          attachments: [],
          draftAttachments: attachments,
          pendingAttachmentIds: [],
        };
      }),
    );
    await runDrain();
    expect(state.prepare).toHaveBeenCalledOnce();
    expectWorkerRecovery();
  });

  it("delivers once using the assigned PM's current settings and leaves the worker draft alone", async () => {
    await state.manager.update({
      ...queued,
      runtimeMode: "full-access",
      interactionMode: "default",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "old-model" },
    });
    appAtomRegistry.set(state.threadShells, [
      { ...lead, runtimeMode: "approval-required", interactionMode: "plan" },
      worker,
    ]);
    await runDrain();
    expect(state.runtime).not.toHaveBeenCalled();
    expect(state.interaction).not.toHaveBeenCalled();
    expect(state.start.mock.calls[0]?.[0].input).not.toHaveProperty("modelSelection");
    expect(state.start).toHaveBeenCalledOnce();
    expect(state.start).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          threadId: queued.threadId,
          message: expect.objectContaining({ text: queued.text }),
        }),
      }),
    );
    expect(remaining()).toEqual([]);
    expect(state.draftText).toBe("Keep this draft separate");
  });

  it("waits for an omitted worker's family before delivering to its PM", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.cleanups.push(() => vi.useRealTimers());
    state.config.shellThreadFamilies = true;
    state.familyPending = true;
    const release = vi.fn();
    state.familyMount.mockReturnValueOnce(release);
    appAtomRegistry.set(state.threadShells, [lead]);
    await runDrain();
    expect(state.familyMount).toHaveBeenCalledWith(
      appAtomRegistry,
      worker.environmentId,
      worker.id,
    );
    expect(remaining()).toEqual([queued]);
    expect(state.start).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    state.familyPending = false;
    appAtomRegistry.set(state.threadShells, [lead, worker]);
    const completed = runDrain();
    vi.advanceTimersByTime(threadOutboxRetryDelayMs(1));
    await completed;
    expect(state.start).toHaveBeenCalledOnce();
    expect(state.start).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          threadId: lead.id,
          message: expect.objectContaining({ text: queued.text }),
        }),
      }),
    );
    expect(remaining()).toEqual([]);
    expect(state.draftText).toBe("Keep this draft separate");
    expect(release).toHaveBeenCalledOnce();
  });

  it("restores the worker draft when its PM is missing before delivery", async () => {
    appAtomRegistry.set(state.threadShells, [worker]);
    await runDrain();
    expectWorkerRecovery();
  });
});
