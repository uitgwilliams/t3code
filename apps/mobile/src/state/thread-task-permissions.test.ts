import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  v2Now,
  v2Projection,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import type { DraftComposerImageAttachment } from "../lib/composerImages";
import type { QueuedRunEdit } from "./queued-run-edit";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import {
  type PendingThreadRequests,
  sendApprovalFeedback,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PendingApprovalCardProps } from "../features/threads/PendingApprovalCard";
import * as Cause from "effect/Cause";
import { setProjectLeadUnlocked } from "@t3tools/client-runtime/state/threads";
import { prepareTurnAttachments } from "../lib/attachmentUpload";
import * as Effect from "effect/Effect";

const state = vi.hoisted(() => ({
  grantedEnvironments: new Set<string>(),
  connectionState: "connected",
  draft: {
    text: "Keep my draft",
    attachments: [] as DraftComposerImageAttachment[],
    context: undefined as OrchestrationMessageContext | undefined,
    modelSelection: undefined as ModelSelection | undefined,
    runtimeMode: undefined as RuntimeMode | undefined,
  },
  serverConfig: null as ServerConfig | null,
  projection: null as OrchestrationV2ThreadProjection | null,
  pendingRequests: { approvals: [], userInputs: [] } as PendingThreadRequests,
  enqueue: vi.fn(async (_message: QueuedThreadMessage): Promise<void> => {}),
  queuedEdit: null as QueuedRunEdit | null,
  editQueuedRun: vi.fn(),
  freshPending: false,
  compactModel: null as string | null,
  compactDueAt: "",
  setFreshPending: vi.fn(),
  clearDraft: vi.fn(),
  appendAttachments: vi.fn(),
  mergeDraft: vi.fn(async () => {}),
  holdDraft: vi.fn(),
  finishDraft: vi.fn(),
  flushDrafts: vi.fn(async () => {}),
  fileHolds: [] as string[],
  questionDrafts: {} as Record<
    string,
    { text: string; attachments: DraftComposerImageAttachment[] }
  >,
  approve: vi.fn(),
  parentApproval: null as PendingApprovalCardProps | null,
  answer: vi.fn(),
  dismiss: vi.fn(),
  feedback: vi.fn(),
  startTurn: vi.fn(),
  updateSettings: vi.fn(),
  question: {
    id: "language",
    header: "Language",
    question: "Which language?",
    options: [{ label: "TypeScript", description: "Use the existing code" }],
    multiSelect: false,
  },
  thread: {
    id: "thread",
    environmentId: "secondary",
    title: "Worker task",
    archivedAt: null as string | null,
    deletedAt: null as string | null,
    delegatedFrom: null as { environmentId: string; threadId: string; title: string } | null,
    lineage: {
      rootThreadId: "thread",
      parentThreadId: null as string | null,
      relationshipToParent: null as string | null,
    },
    projectId: "project",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    latestRun: null as unknown,
  },
  threadsById: new Map<string, unknown>(),
  projectsById: new Map<string, unknown>(),
  remoteRuntimes: new Map<string, { connectionState: string; serverConfig: ServerConfig | null }>(),
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: <A>(callback: A) => callback,
  useEffect: () => {},
  useLayoutEffect: () => {},
  useRef: <A>(current: A) => ({ current }),
  useMemo: <A>(factory: () => A) => factory(),
  useState: <A>(initial: A | (() => A)) => [
    typeof initial === "function" ? (initial as () => A)() : initial,
    vi.fn(),
  ],
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  // The testing entry renders the English source with no provider and no React.
  const sourceGT = await gt.getGT();
  return {
    ...gt,
    useGT: () => sourceGT,
    useLocale: () => "en",
    useMessages: () => gt.mSource,
  };
});
vi.mock("@t3tools/client-runtime/state/context-window", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/context-window")>()),
  compactBeforeSendTokens: (input: { readonly selection: ModelSelection; readonly now: string }) =>
    input.selection.model === state.compactModel && input.now >= state.compactDueAt
      ? 248_000
      : null,
}));
vi.mock("../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../lib/attachmentUpload", async () => {
  const { Effect } = await import("effect");
  return {
    prepareTurnAttachments: vi.fn(
      (input: { readonly attachments: ReadonlyArray<{ readonly id: string }> }) =>
        Effect.succeed({
          status: "ready",
          attachments: input.attachments.map((attachment) => ({
            type: "image",
            id: `uploaded-${attachment.id}`,
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 1,
          })),
        }),
    ),
  };
});
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../lib/composerAttachmentPreviewRetention", () => ({
  retainComposerAttachmentFileForPreview: (attachment: { readonly fileUri: string }) => {
    state.fileHolds.push(attachment.fileUri);
    return () => {
      state.fileHolds.splice(state.fileHolds.indexOf(attachment.fileUri), 1);
    };
  },
}));
vi.mock("./queued-run-edit", async () => ({
  ...(await import("./queued-edit-draft-key")),
  useQueuedRunEdit: () => null,
  getQueuedRunEdit: () => state.queuedEdit,
  keptQueuedEditAttachments: () => [],
  startQueuedRunEditSave: () => () => true,
  resolveQueuedEditPayload: () => ({ attachments: [] }),
}));
vi.mock("./preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})) };
});
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  ScrollView: ({ children }: { children: import("react").ReactNode }) => children,
  View: "div",
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: "div" },
  useAnimatedStyle: () => ({}),
}));
vi.mock("../components/ui/AppText", () => ({ AppText: "span" }));
vi.mock("../features/threads/PendingApprovalCard", () => ({
  PendingApprovalCard: (props: PendingApprovalCardProps) => {
    state.parentApproval = props;
    return null;
  },
}));
vi.mock("@effect/atom-react", async () => {
  const { appAtomRegistry } = await import("./atom-registry");
  return { useAtomValue: <A>(atom: Atom.Atom<A>) => appAtomRegistry.get(atom) };
});
vi.mock("./entities", () => ({
  useEnvironmentServerConfig: () => null,
  useServerConfigs: () => new Map(),
  useProjects: () => [...state.projectsById.values()],
  useThreadShell: (ref: { readonly threadId: string } | null) =>
    ref ? (state.threadsById.get(ref.threadId) ?? null) : null,
  useProject: (ref: { readonly projectId: string } | null) =>
    ref ? (state.projectsById.get(ref.projectId) ?? null) : null,
}));
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("./query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));
vi.mock("./session", () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.grantedEnvironments.has(environmentId),
}));
vi.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: state.thread,
    selectedThreadCreation: null,
    selectedEnvironmentRuntime: {
      connectionState: state.connectionState,
      serverConfig: state.serverConfig,
    },
  }),
}));
vi.mock("./use-thread-detail", () => ({
  useSelectedThreadProjection: () =>
    state.projection === null ? null : { projection: state.projection },
  useSelectedThreadOutline: () =>
    state.projection === null ? null : { projection: state.projection },
  useQuietThreadStructure: (ref: unknown) =>
    ref === null || state.projection === null ? null : { projection: state.projection },
  useQuietVisibleTurnItems: () => [],
  useThreadStructureValue: <A>(ref: unknown, select: (structure: unknown) => A) =>
    select(ref === null ? null : state.projection),
  useQuietVisibleTurnItemsValue: <A>(_ref: unknown, select: (rows: ReadonlyArray<never>) => A) =>
    select([]),
  useSelectedThreadPendingRequests: () => state.pendingRequests,
}));
vi.mock("./use-atom-command", () => ({ useAtomCommand: <A>(command: A) => command }));
vi.mock("./projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentProjects: {
      get projectsAtom() {
        return Atom.make([...state.projectsById.values()]);
      },
    },
  };
});
vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentThreadShells: {
      threadShellAtom: (ref: { threadId: string }) =>
        Atom.make(state.threadsById.get(ref.threadId) ?? null),
    },
    environmentThreadDetails: {
      queueWorkflowAtom: () => Atom.make(null),
      checkpointSummariesAtom: () => Atom.make([]),
      sequenceAtom: () => Atom.make(0),
      pendingRequestsAtom: () => Atom.make(state.pendingRequests),
    },
    childThreadApprovalsAtom: () =>
      Atom.make([
        {
          thread: { environmentId: state.thread.environmentId, threadId: state.thread.id },
          title: state.thread.title,
          approval: state.pendingRequests.approvals[0],
        },
      ]),
    threadEnvironment: {
      respondToApproval: state.approve,
      respondToUserInput: state.answer,
      dismissUserInput: state.dismiss,
      uploadFeedback: state.feedback,
      startTurn: state.startTurn,
      editQueuedRun: state.editQueuedRun,
    },
  };
});
vi.mock("./use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return { dispatchingQueuedMessageIdsAtom: Atom.make({}), useThreadOutboxMessages: () => ({}) };
});
vi.mock("./thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  const queuedMessagesByThreadKeyAtom = Atom.make<
    Record<string, ReadonlyArray<QueuedThreadMessage>>
  >({}).pipe(Atom.keepAlive);
  return {
    threadOutboxManager: { queuedMessagesByThreadKeyAtom },
    enqueueThreadOutboxMessage: state.enqueue,
  };
});
vi.mock("./composer-attachment-uploads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    composerAttachmentUploadsAtom: Atom.make({}),
    composerAttachmentUploadBlockReason: () => null,
    composerAttachmentsStillUploading: () => false,
    uploadComposerAttachmentShared: vi.fn(),
  };
});
vi.mock("./use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    composerDraftsAtom: Atom.make({}),
    composerContextImportsAtom: Atom.make({}),
    getComposerDraftSnapshot: () => state.draft,
    isFreshSessionPending: () => state.freshPending,
    setFreshSessionPending: state.setFreshPending,
    clearComposerDraftContent: state.clearDraft,
    clearComposerDraft: state.clearDraft,
    flushComposerDrafts: state.flushDrafts,
    keepUnsentMessage: state.holdDraft,
    setComposerDraftText: (_key: string, text: string) => {
      state.draft.text = text;
    },
    updateComposerDraftSettings: state.updateSettings,
    ensureComposerDraftsLoaded: () => {},
    scheduleUnusedComposerAttachmentCleanup: () => {},
    appendComposerDraftAttachments: state.appendAttachments,
    appendComposerDraftText: vi.fn(),
    mergeComposerDraftContent: state.mergeDraft,
    removeComposerDraftAttachment: vi.fn(),
    useComposerDraft: () => state.draft,
    useComposerDraftSettings: () => state.draft,
    questionAttachmentDraftsAtom: () => Atom.make(state.questionDrafts),
  };
});
vi.mock("../lib/composerImages", () => ({
  isFileBackedComposerAttachment: (attachment: { readonly fileUri?: string }) =>
    attachment.fileUri !== undefined,
  convertPastedImagesToAttachments: vi.fn(),
  pickComposerFiles: vi.fn(),
  pickComposerMedia: vi.fn(),
}));
vi.mock("../lib/commandMetadata", () => ({
  makeQueuedMessageMetadata: () => ({
    messageId: "message",
    commandId: "command",
    createdAt: "2026-09-05T00:00:00.000Z",
  }),
}));
vi.mock("../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("./use-remote-environment-registry", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentConnectedAtom: (environmentId: string) =>
      Atom.make(
        (state.remoteRuntimes.get(environmentId)?.connectionState ?? state.connectionState) ===
          "connected",
      ),
    setPendingConnectionError: vi.fn(),
    useRemoteEnvironmentRuntime: (environmentId: string | null) =>
      environmentId === null
        ? null
        : (state.remoteRuntimes.get(environmentId) ?? {
            connectionState: state.connectionState,
            serverConfig: state.serverConfig,
          }),
  };
});

import { ChildThreadApprovals } from "../features/threads/ChildThreadApprovals";
import { Alert } from "react-native";
import { clearThreadComposerError, threadComposerErrorsAtom } from "./thread-composer-error";
import { useThreadComposerState } from "./use-thread-composer-state";
import { threadOutboxManager } from "./thread-outbox";
import {
  pendingRequestErrorsAtom,
  useSelectedThreadRequests,
} from "./use-selected-thread-requests";
import { appAtomRegistry } from "./atom-registry";
import {
  questionAttachmentDraftKey,
  questionAttachmentPreparationAtom,
} from "./question-attachments";
import { appendComposerDraftText, composerDraftsAtom } from "./use-composer-drafts";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";

const NO_SIDE_CHATS = { startSideChat: async () => false };

beforeEach(() => {
  state.queuedEdit = null;
  state.grantedEnvironments = new Set(["primary"]);
  state.connectionState = "connected";
  appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
  state.draft = {
    text: "Keep my draft",
    attachments: [],
    context: undefined,
    modelSelection: undefined,
    runtimeMode: undefined,
  };
  state.freshPending = false;
  state.questionDrafts = {};
  state.compactModel = null;
  state.compactDueAt = "";
  state.thread.latestRun = null;
  state.threadsById.clear();
  state.projectsById.clear();
  state.remoteRuntimes.clear();
  appAtomRegistry.set(threadComposerErrorsAtom, {});
  appAtomRegistry.set(pendingRequestErrorsAtom, {});
  state.projection = null;
  state.serverConfig = {
    providers: [{ instanceId: "codex", driver: "codex", enabled: true }],
    environment: { capabilities: {} },
  } as unknown as ServerConfig;
  state.pendingRequests = {
    approvals: [
      {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        createdAt: "2026-09-05T00:00:00.000Z",
        responseCapability: "live",
      },
    ],
    userInputs: [],
  };
  vi.clearAllMocks();
  state.holdDraft.mockImplementation(() => state.finishDraft);
  state.finishDraft.mockReturnValue(true);
  state.approve.mockResolvedValue(AsyncResult.success(undefined));
  state.answer.mockResolvedValue(AsyncResult.success(undefined));
  state.dismiss.mockResolvedValue(AsyncResult.success(undefined));
  state.feedback.mockResolvedValue(AsyncResult.success({ feedbackId: "feedback" }));
  state.startTurn.mockResolvedValue(AsyncResult.success(undefined));
});

describe("mobile task permissions", () => {
  it("consumes an approval reply without queueing a parent message", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    const requests = useSelectedThreadRequests();
    const approval = { ...state.pendingRequests.approvals[0]!, supportsFeedback: true };
    const messageId = await composer.onSendMessage(undefined, async (text) =>
      (await sendApprovalFeedback(approval, text, requests.onRespondToApproval))
        ? "responded"
        : false,
    );
    expect(messageId).toBeNull();
    expect(state.approve).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: {
        threadId: "thread",
        requestId: "approval",
        decision: "decline",
        feedback: "Keep my draft",
      },
    });
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).toHaveBeenCalledOnce();
  });

  it("keeps a connected read-only task's draft instead of queueing it with another environment's grant", async () => {
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(await composer.onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
    composer.onChangeDraftMessage("Edited locally");
    expect(state.draft.text).toBe("Edited locally");
  });

  it("compacts a stale thread before sending unless kept or a fresh session is armed", async () => {
    state.grantedEnvironments.add("secondary");
    state.projection = {
      thread: {
        ...state.thread,
        activeProviderThreadId: null,
        lineage: { rootThreadId: "thread", parentThreadId: null, relationshipToParent: null },
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [],
      updatedAt: DateTime.makeUnsafe(0),
    } as unknown as OrchestrationV2ThreadProjection;
    state.compactModel = "gpt-5.4";
    // The notice's minute clock (the epoch here) trails a deadline the send's exact time has passed.
    state.compactDueAt = "2026-01-01T00:00:00.000Z";
    const unannounced = useThreadComposerState(NO_SIDE_CHATS);
    expect(unannounced.compactBeforeSend).toBeNull();
    await unannounced.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
    );
    state.compactDueAt = "";
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(composer.compactBeforeSend?.tokens).toBe(248_000);
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ compactBeforeSend: true }),
    );
    // A model picked after the last render still decides the send.
    state.draft = {
      ...state.draft,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    };
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
    );
    state.draft = { ...state.draft, modelSelection: undefined };
    composer.compactBeforeSend?.toggleKeepFullHistory();
    const kept = useThreadComposerState(NO_SIDE_CHATS);
    expect(kept.compactBeforeSend?.keepFullHistory).toBe(true);
    kept.compactBeforeSend?.toggleKeepFullHistory();
    const compactAgain = useThreadComposerState(NO_SIDE_CHATS);
    expect(compactAgain.compactBeforeSend?.keepFullHistory).toBe(false);
    await compactAgain.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ compactBeforeSend: true }),
    );
    compactAgain.compactBeforeSend?.toggleKeepFullHistory();
    await useThreadComposerState(NO_SIDE_CHATS).onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
    );
    // Keeping covers one send, as on web.
    expect(useThreadComposerState(NO_SIDE_CHATS).compactBeforeSend?.keepFullHistory).toBe(false);
    state.freshPending = true;
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
    );
    expect(state.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ freshContext: true }));
  });

  it("starts a side chat for /side instead of sending to the thread", async () => {
    state.grantedEnvironments.add("secondary");
    state.serverConfig = {
      ...state.serverConfig,
      environment: { capabilities: { sideChats: true } },
    } as ServerConfig;
    // The thread gets the composer's mode and model only on its next send.
    const selection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    };
    state.draft = {
      ...state.draft,
      text: "/side why does this fail?",
      modelSelection: selection,
      runtimeMode: "approval-required",
    };
    const startSideChat = vi.fn(async () => true);
    const composer = useThreadComposerState({ startSideChat });
    expect(composer.sideChatUnavailableReason).toBeNull();
    expect(await composer.onSendMessage()).toBeNull();
    expect(startSideChat).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "secondary", threadId: "thread" },
      {
        text: "why does this fail?",
        attachments: [],
        draftAttachments: [],
        titleSeed: "why does this fail?",
      },
      { runtimeMode: "approval-required", modelSelection: selection },
    );
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).toHaveBeenCalled();

    // Attachments and context go to the side chat, bound to their uploaded ids.
    vi.clearAllMocks();
    const imageRecord = {
      version: 1,
      kind: "image",
      contextId: "image-shot",
      label: "shot.png",
      attachmentId: "shot",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1,
    } as OrchestrationMessageContext["records"][number];
    state.draft = {
      ...state.draft,
      text: "/side what is this?",
      attachments: [
        { id: "shot", type: "image", name: "shot.png" } as DraftComposerImageAttachment,
      ],
      context: { version: 1, records: [imageRecord] },
    };
    expect(await useThreadComposerState({ startSideChat }).onSendMessage()).toBeNull();
    expect(startSideChat).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "secondary", threadId: "thread" },
      expect.objectContaining({
        text: "what is this?",
        attachments: [expect.objectContaining({ id: "uploaded-shot" })],
        draftAttachments: [expect.objectContaining({ id: "shot" })],
        context: { version: 1, records: [{ ...imageRecord, attachmentId: "uploaded-shot" }] },
      }),
      expect.anything(),
    );
    expect(state.clearDraft).toHaveBeenCalled();
    state.draft = { ...state.draft, context: undefined };

    // Hold the original command and its file until the side chat reports failure.
    vi.clearAllMocks();
    let heldDuringStart: string[] = [];
    startSideChat.mockImplementationOnce(async () => {
      heldDuringStart = [...state.fileHolds];
      return false;
    });
    const shot = { id: "shot", fileUri: "file:///shot.png" } as DraftComposerImageAttachment;
    const sent = { ...state.draft, attachments: [shot] };
    state.draft = sent;
    const restoring = useThreadComposerState({ startSideChat });
    expect(await restoring.onSendMessage()).toBeNull();
    expect(state.holdDraft).toHaveBeenCalledWith(
      "secondary:thread",
      sent,
      state.thread.runtimeMode,
    );
    expect(state.finishDraft).toHaveBeenCalledExactlyOnceWith(true);
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(heldDuringStart).toEqual(["file:///shot.png"]);
    expect(state.fileHolds).toEqual([]);
    // A model the send would refuse does not start a side chat either.
    vi.clearAllMocks();
    state.serverConfig = {
      ...state.serverConfig,
      providers: [{ instanceId: "codex", driver: "codex", enabled: false }],
    } as unknown as ServerConfig;
    state.draft = { ...state.draft, attachments: [] };
    expect(await useThreadComposerState({ startSideChat }).onSendMessage()).toBeNull();
    expect(startSideChat).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledOnce();
  });

  it("rechecks a retained send callback before clearing or queueing the draft", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    state.grantedEnvironments.delete("secondary");
    expect(await composer.onSendMessage()).toBeNull();
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.enqueue).not.toHaveBeenCalled();
    state.grantedEnvironments.add("secondary");
    expect(await composer.onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: "secondary",
        threadId: "thread",
        text: "Keep my draft",
      }),
    );
  });

  it("snapshots an explicit mode against the thread and consumes the draft pick", async () => {
    state.grantedEnvironments.add("secondary");
    state.draft.runtimeMode = "auto";
    const queued = Promise.withResolvers<void>();
    state.enqueue.mockImplementationOnce(() => queued.promise);
    expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeMode: "auto",
        expectedRuntimeMode: state.thread.runtimeMode,
      }),
    );
    expect(state.clearDraft).toHaveBeenCalledWith(
      "secondary:thread",
      expect.objectContaining({ clearRuntimeMode: true }),
    );
    try {
      expect(state.holdDraft).toHaveBeenCalledWith(
        "secondary:thread",
        expect.objectContaining({ text: state.draft.text, runtimeMode: "auto" }),
        state.thread.runtimeMode,
      );
      expect(state.finishDraft).not.toHaveBeenCalled();
    } finally {
      queued.resolve();
      await queued.promise;
    }
    expect(state.finishDraft).toHaveBeenCalledExactlyOnceWith(false);
    expect(state.finishDraft).toHaveBeenCalledBefore(state.flushDrafts);
  });

  it("captures the thread mode for recovery when ordinary enqueue fails during newer typing", async () => {
    state.grantedEnvironments.add("secondary");
    state.draft.runtimeMode = "approval-required";
    const queued = Promise.withResolvers<void>();
    state.enqueue.mockReturnValueOnce(queued.promise);

    expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
    state.draft = { ...state.draft, text: "Typed while waiting", runtimeMode: undefined };
    queued.reject(new Error("Outbox write failed"));
    await queued.promise.catch(() => {});

    expect(state.holdDraft).toHaveBeenCalledWith(
      "secondary:thread",
      expect.objectContaining({ text: "Keep my draft", runtimeMode: "approval-required" }),
      "full-access",
    );
    expect(state.finishDraft).toHaveBeenCalledExactlyOnceWith(true);
    expect(state.finishDraft).toHaveBeenCalledBefore(state.flushDrafts);
  });

  it("captures the last queued permission pick when sending again offline", async () => {
    state.connectionState = "disconnected";
    const original = state.thread.runtimeMode;
    state.thread.runtimeMode = "approval-required";
    try {
      state.draft.runtimeMode = "auto";
      const composer = useThreadComposerState(NO_SIDE_CHATS);
      expect(await composer.onSendMessage()).toBe("message");
      const first = state.enqueue.mock.calls[0]![0];
      const laterLegacyRecord = {
        ...first,
        messageId: MessageId.make("legacy"),
        commandId: CommandId.make("legacy"),
        runtimeMode: "approval-required",
        expectedRuntimeMode: undefined,
      } as const;
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
        "secondary:thread": [first, laterLegacyRecord],
      });
      state.draft.runtimeMode = "full-access";
      expect(await composer.onSendMessage()).toBe("message");
      expect(state.enqueue).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ runtimeMode: "auto", expectedRuntimeMode: "approval-required" }),
      );
      expect(state.enqueue).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ runtimeMode: "full-access", expectedRuntimeMode: "auto" }),
      );
      // The queue can drain before the thread reflects the accepted raise.
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
      state.draft.runtimeMode = "approval-required";
      expect(await composer.onSendMessage()).toBe("message");
      expect(state.enqueue).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({
          runtimeMode: "approval-required",
          expectedRuntimeMode: "approval-required",
        }),
      );
    } finally {
      state.thread.runtimeMode = original;
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
    }
  });

  // `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
  it("sends an empty thread's first message to an installed agent when its stored one is missing", async () => {
    state.grantedEnvironments.add("secondary");
    const claude = ProviderInstanceId.make("claudeAgent");
    state.serverConfig = {
      ...state.serverConfig,
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: false,
          status: "error",
          auth: { status: "unknown" },
          models: [],
          slashCommands: [],
        },
        {
          instanceId: claude,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          models: [{ slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false }],
          slashCommands: [],
        },
      ],
    } as unknown as ServerConfig;
    expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSelection: expect.objectContaining({ instanceId: claude }),
      }),
    );
  });

  it("queues a goal command with the thread's settings and leaves the draft alone", async () => {
    state.grantedEnvironments.add("secondary");
    state.draft.modelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5-5",
    };
    Object.assign(state.draft, { runtimeMode: "approval-required" });
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(await composer.onSendCommand("/goal clear")).toBe("message");
    expect(state.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId: "secondary",
        threadId: "thread",
        text: "/goal clear",
        restoreToDraft: false,
        attachments: [],
        modelSelection: state.thread.modelSelection,
        runtimeMode: state.thread.runtimeMode,
      }),
    );
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.draft.text).toBe("Keep my draft");
  });

  it("rechecks the operate grant before queueing a command", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    state.grantedEnvironments.delete("secondary");
    expect(await composer.onSendCommand("/goal clear")).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it("rechecks the target environment before an approval response", async () => {
    state.grantedEnvironments.add("secondary");
    const requests = useSelectedThreadRequests();
    state.grantedEnvironments.delete("secondary");
    await requests.onRespondToApproval(RuntimeRequestId.make("approval"), "accept");
    expect(state.approve).not.toHaveBeenCalled();
    state.grantedEnvironments.add("secondary");
    await requests.onRespondToApproval(RuntimeRequestId.make("approval"), "accept");
    expect(state.approve).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: { threadId: "thread", requestId: "approval", decision: "accept" },
    });
  });

  it("shares the child approval refusal with the parent and clears it on interrupted retry", async () => {
    state.grantedEnvironments.add("secondary");
    const requestId = RuntimeRequestId.make("approval");
    const key = userInputDraftKey("secondary", "thread", requestId);
    state.approve.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Refused"))));
    await useSelectedThreadRequests().onRespondToApproval(requestId, "accept");
    expect(appAtomRegistry.get(pendingRequestErrorsAtom)[key]).toBe("Refused");

    renderToStaticMarkup(
      createElement(ChildThreadApprovals, {
        threadRef: {
          environmentId: EnvironmentId.make("secondary"),
          threadId: ThreadId.make("parent"),
        },
        maxHeight: { value: 400 } as Parameters<typeof ChildThreadApprovals>[0]["maxHeight"],
      }),
    );
    expect(state.parentApproval?.threadId).toBe("thread");
    const reply = Promise.withResolvers<ReturnType<typeof AsyncResult.failure>>();
    state.approve.mockReturnValueOnce(reply.promise);
    const retry = state.parentApproval!.onRespond(requestId, "accept");
    expect(appAtomRegistry.get(pendingRequestErrorsAtom)[key]).toBeUndefined();
    reply.resolve(AsyncResult.failure(Cause.interrupt()));
    await retry;
    expect(appAtomRegistry.get(pendingRequestErrorsAtom)[key]).toBeUndefined();
    state.approve.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Offline"))));
    await state.parentApproval!.onRespond(requestId, "accept");
    expect(appAtomRegistry.get(pendingRequestErrorsAtom)[key]).toBe("Offline");
  });

  it.each(["approval", "live", "message", "dismiss"] as const)(
    "scopes a refused %s response and clears it on retry",
    async (action) => {
      state.grantedEnvironments.add("secondary");
      const approval = action === "approval";
      const requestId = RuntimeRequestId.make(approval ? "approval" : "input");
      const key = userInputDraftKey("secondary", "thread", requestId);
      state.pendingRequests = {
        ...state.pendingRequests,
        userInputs: [
          {
            requestId,
            responseCapability: action === "live" ? "live" : "message",
            dismissible: action === "dismiss",
            createdAt: "2026-09-05T00:00:00.000Z",
            questions: [{ ...state.question, initialAnswer: "TypeScript" }],
          },
        ],
      };
      const requests = useSelectedThreadRequests();
      const [command, respond] = approval
        ? [state.approve, () => requests.onRespondToApproval(requestId, "accept")]
        : action === "dismiss"
          ? [state.dismiss, requests.onDismissUserInput]
          : [state.answer, requests.onSubmitUserInput];
      const reason = approval
        ? "Only the user can approve or decline it."
        : "Only the user, or the thread's direct parent when it is a delegated child, can answer it.";
      const kind = approval ? "approval request" : "question card";
      const message = `Refused: the ${kind} in thread "Task" (thread) is still open. ${reason} Do not retry.`;
      command.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error(message))));
      await respond();
      expect(appAtomRegistry.get(pendingRequestErrorsAtom)).toEqual({
        [key]:
          "This device can't answer this request. Open this thread on another device where you're signed in and answer it there.",
      });
      if (!approval)
        expect(useSelectedThreadRequests().activePendingUserInputAnswers).toEqual({
          language: "TypeScript",
        });
      command.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
      const retry = respond();
      expect(appAtomRegistry.get(pendingRequestErrorsAtom)[key]).toBeUndefined();
      await retry;
      expect(appAtomRegistry.get(pendingRequestErrorsAtom)[key]).toBeUndefined();
    },
  );

  it.each([
    ["a typed", "Maybe this shade"],
    ["an image-only", ""],
  ])(
    "moves %s answer's image to the thread draft when an option replaces it, and sends the option alone",
    async (_kind, typed) => {
      state.grantedEnvironments.add("secondary");
      const requestId = RuntimeRequestId.make("input");
      state.pendingRequests = {
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-09-05T00:00:00.000Z",
            responseCapability: "live",
            dismissible: false,
            questions: [state.question],
          },
        ],
      };
      const key = questionAttachmentDraftKey(
        EnvironmentId.make("secondary"),
        ThreadId.make("thread"),
        requestId,
        state.question.id,
      );
      const image: DraftComposerImageAttachment = {
        type: "image",
        id: "shade",
        name: "shade.png",
        mimeType: "image/png",
        sizeBytes: 5,
        previewUri: "file:///shade.png",
        fileUri: "file:///shade.png",
        uploadedAttachmentId: "uploaded-shade",
        uploadEnvironmentId: EnvironmentId.make("secondary"),
      };
      appAtomRegistry.set(composerDraftsAtom, { [key]: { text: "", attachments: [image] } });
      state.appendAttachments.mockReturnValueOnce(0);
      state.clearDraft.mockImplementationOnce((draftKey: string) => {
        const { [draftKey]: _cleared, ...drafts } = appAtomRegistry.get(composerDraftsAtom);
        appAtomRegistry.set(composerDraftsAtom, drafts);
      });
      // The mocked draft store serves one draft for every key.
      state.draft.attachments = [image];
      if (typed) {
        useSelectedThreadRequests().onChangeUserInputCustomAnswer(
          requestId,
          state.question.id,
          typed,
        );
      }

      useSelectedThreadRequests().onSelectUserInputOption(requestId, state.question, "TypeScript");

      expect(state.appendAttachments).toHaveBeenCalledWith(
        "secondary:thread",
        [image],
        expect.anything(),
      );
      await useSelectedThreadRequests().onSubmitUserInput();
      expect(state.answer).toHaveBeenCalledWith({
        environmentId: "secondary",
        input: {
          threadId: "thread",
          requestId: "input",
          answers: { language: "TypeScript" },
          answerSources: { language: { optionIds: ["TypeScript"], source: "option" } },
        },
      });
    },
  );

  it.each([
    ["the thread draft has no room for it", "Too many attachments", 0],
    ["a two-image batch is still being prepared", "Attachments are not ready", 1],
  ])(
    "does not take an option over an image-only answer while %s",
    async (_reason, alert, preparing) => {
      state.grantedEnvironments.add("secondary");
      const requestId = RuntimeRequestId.make(`refused-${preparing}`);
      state.pendingRequests = {
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-09-05T00:00:00.000Z",
            responseCapability: "live",
            dismissible: false,
            questions: [state.question],
          },
        ],
      };
      const key = questionAttachmentDraftKey(
        EnvironmentId.make("secondary"),
        ThreadId.make("thread"),
        requestId,
        state.question.id,
      );
      const image: DraftComposerImageAttachment = {
        type: "image",
        id: "shade",
        name: "shade.png",
        mimeType: "image/png",
        sizeBytes: 5,
        previewUri: "file:///shade.png",
        fileUri: "file:///shade.png",
        uploadedAttachmentId: "uploaded-shade",
        uploadEnvironmentId: EnvironmentId.make("secondary"),
      };
      const draft = { text: "", attachments: [image] };
      appAtomRegistry.set(composerDraftsAtom, { [key]: draft });
      state.questionDrafts = { [key]: draft };
      state.draft.attachments = [image];
      if (!preparing) state.appendAttachments.mockReturnValueOnce(1);
      // One paste or picker batch is one preparation, however many images it holds.
      appAtomRegistry.set(questionAttachmentPreparationAtom, preparing ? { [key]: preparing } : {});

      useSelectedThreadRequests().onSelectUserInputOption(requestId, state.question, "TypeScript");

      expect(Alert.alert).toHaveBeenCalledWith(alert);
      expect(state.clearDraft).not.toHaveBeenCalled();
      if (preparing) expect(state.appendAttachments).not.toHaveBeenCalled();
      // The image is still the question's answer, with no option beside it.
      const answer = useSelectedThreadRequests().activePendingUserInputDrafts[state.question.id];
      expect(answer).toMatchObject({ attachmentCount: 1 });
      expect(answer).not.toHaveProperty("selectedOptionValues");
    },
  );

  it.each([
    { closed: "cancelled", status: "cancelled" },
    { closed: "expired", status: "expired" },
    { closed: "dismissed", status: "resolved" },
  ] as const)(
    "returns a typed custom answer to the thread draft when its question is $closed",
    async ({ closed, status }) => {
      const requestId = RuntimeRequestId.make(`unsent-${closed}`);
      const environmentId = EnvironmentId.make("secondary");
      const threadId = ThreadId.make("thread");
      state.draft.text = "";
      state.pendingRequests = {
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-09-05T00:00:00.000Z",
            responseCapability: "live",
            dismissible: false,
            questions: [state.question],
          },
        ],
      };
      const typed = "A long answer I typed but did not send";
      useSelectedThreadRequests().onChangeUserInputCustomAnswer(
        requestId,
        state.question.id,
        typed,
      );

      if (closed === "dismissed") {
        state.grantedEnvironments.add(environmentId);
        await useSelectedThreadRequests().onDismissUserInput();
        expect(state.dismiss).toHaveBeenCalledOnce();
      }
      const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
      announce([{ id: requestId, status: "pending" }]);
      announce([{ id: requestId, status }]);

      const threadDraftWrites = [
        state.draft.text,
        ...vi.mocked(appendComposerDraftText).mock.calls,
        ...state.mergeDraft.mock.calls,
      ].filter((write) => JSON.stringify(write).includes(typed));
      expect(threadDraftWrites).not.toEqual([]);
    },
  );

  it("keeps answer drafts editable after revocation while blocking their submission", async () => {
    state.pendingRequests = {
      approvals: [],
      userInputs: [
        {
          requestId: RuntimeRequestId.make("input"),
          createdAt: "2026-09-05T00:00:00.000Z",
          responseCapability: "live",
          dismissible: false,
          questions: [state.question],
        },
      ],
    };
    const requestId = RuntimeRequestId.make("input");
    useSelectedThreadRequests().onSelectUserInputOption(requestId, state.question, "TypeScript");
    state.grantedEnvironments.add("secondary");
    const requests = useSelectedThreadRequests();
    expect(requests.activePendingUserInputAnswers).toEqual({ language: "TypeScript" });
    state.grantedEnvironments.delete("secondary");
    await requests.onSubmitUserInput();
    expect(state.answer).not.toHaveBeenCalled();
    expect(useSelectedThreadRequests().activePendingUserInputAnswers).toEqual({
      language: "TypeScript",
    });
    state.grantedEnvironments.add("secondary");
    await requests.onSubmitUserInput();
    expect(state.answer).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: {
        threadId: "thread",
        requestId: "input",
        answers: { language: "TypeScript" },
        answerSources: { language: { source: "option", optionIds: ["TypeScript"] } },
      },
    });
  });
});

describe("mobile handoff preview and submission", () => {
  it("follows project enablement and provider availability for the selected destination", async () => {
    state.grantedEnvironments.add("secondary");
    const instanceId = ProviderInstanceId.make("antigravity");
    const projectId = ProjectId.make(state.thread.projectId);
    const selection = { instanceId, model: "gemini" };
    const provider = {
      instanceId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: false,
      installed: true,
      auth: { status: "authenticated" as const },
      availability: "available" as "available" | "unavailable",
      models: [{ slug: selection.model }],
      slashCommands: [],
    };
    const projectOverride = { enabled: false };
    state.serverConfig = {
      ...state.serverConfig,
      providers: [provider],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: { [instanceId]: { driver: provider.driver, enabled: false } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: projectOverride } },
        },
      },
    } as unknown as ServerConfig;
    state.draft.modelSelection = selection;
    const source = v2Projection.thread.modelSelection;
    state.projection = {
      ...v2Projection,
      runs: [
        {
          id: RunId.make("source-run"),
          threadId: v2Projection.thread.id,
          ordinal: 1,
          providerInstanceId: source.instanceId,
          modelSelection: source,
          providerThreadId: null,
          userMessageId: MessageId.make("source-message"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: v2Now,
          startedAt: v2Now,
          completedAt: v2Now,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: v2Projection.thread.id,
          sourceItemId: TurnItemId.make("reply"),
          item: {
            id: TurnItemId.make("reply"),
            threadId: v2Projection.thread.id,
            runId: RunId.make("source-run"),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "assistant_message",
            messageId: MessageId.make("reply"),
            status: "completed",
            title: null,
            text: "Task started",
            streaming: false,
            startedAt: v2Now,
            completedAt: v2Now,
            updatedAt: v2Now,
          },
        },
      ],
    };

    const disabled = useThreadComposerState(NO_SIDE_CHATS);
    expect(disabled.pendingHandoff).toBeNull();
    expect(await disabled.onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();

    projectOverride.enabled = true;
    expect(useThreadComposerState(NO_SIDE_CHATS).pendingHandoff).toEqual({
      from: [source],
      to: selection,
    });

    provider.availability = "unavailable";
    const unavailable = useThreadComposerState(NO_SIDE_CHATS);
    expect(unavailable.pendingHandoff).toBeNull();
    expect(await unavailable.onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();

    provider.availability = "available";
    const available = useThreadComposerState(NO_SIDE_CHATS);
    expect(available.pendingHandoff).toEqual({ from: [source], to: selection });
    expect(await available.onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        modelSelection: selection,
        text: "Keep my draft",
      }),
    );
    expect(state.clearDraft).toHaveBeenCalledTimes(1);
  });

  it("routes locked worker sends to the PM and unlocked sends to the worker with !direct", async () => {
    const previousThread = state.thread;
    const leadId = ThreadId.make("lead-thread");
    const workerId = ThreadId.make("worker-thread");
    const projectId = ProjectId.make("project");
    const workerKey = `secondary:${workerId}`;
    const lead = {
      id: leadId,
      environmentId: "secondary",
      projectId,
      title: "Mobile PM",
      archivedAt: null,
      deletedAt: null,
      delegatedFrom: null,
      lineage: { rootThreadId: leadId, parentThreadId: null, relationshipToParent: null },
      modelSelection: { instanceId: "claude", model: "claude-opus-4-6" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      runtime: null,
      latestRun: null,
    };
    const worker = {
      id: workerId,
      environmentId: "secondary",
      projectId,
      title: "Worker task",
      archivedAt: null,
      deletedAt: null,
      delegatedFrom: { environmentId: "secondary", threadId: leadId, title: lead.title },
      lineage: { rootThreadId: workerId, parentThreadId: null, relationshipToParent: null },
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      runtime: null,
      latestRun: null,
    };
    state.grantedEnvironments.add("secondary");
    state.threadsById.set(leadId, lead);
    state.threadsById.set(workerId, worker);
    state.projectsById.set(projectId, {
      id: projectId,
      environmentId: "secondary",
      title: "Mobile",
      leadThreadId: leadId,
    });
    state.thread = worker;
    setProjectLeadUnlocked(workerKey, false);

    try {
      state.draft.text = "Check the build";
      expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
      expect(state.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environmentId: "secondary",
          threadId: leadId,
          workerDraft: { threadId: workerId, text: "Check the build" },
          modelSelection: lead.modelSelection,
          dispatchMode: "queue",
          text: expect.stringMatching(
            /^Re: \[Worker task\]\(.*worker-thread.*\)\nCheck the build$/,
          ),
        }),
      );

      const lockedComposer = useThreadComposerState(NO_SIDE_CHATS);
      lockedComposer.onChangeDraftMessage("Dictated for PM");
      expect(await lockedComposer.onSendMessage()).toBe("message");
      expect(state.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environmentId: "secondary",
          threadId: leadId,
          dispatchMode: "queue",
          text: expect.stringMatching(
            /^Re: \[Worker task\]\(.*worker-thread.*\)\nDictated for PM$/,
          ),
        }),
      );

      setProjectLeadUnlocked(workerKey, true);
      state.draft.text = "Direct worker msg";
      expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
      expect(state.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environmentId: "secondary",
          threadId: workerId,
          modelSelection: worker.modelSelection,
          text: "!direct Direct worker msg",
        }),
      );
      expect(state.enqueue).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ runtimeMode: expect.anything() }),
      );

      const unlockedComposer = useThreadComposerState(NO_SIDE_CHATS);
      unlockedComposer.onChangeDraftMessage("Dictated direct");
      expect(await unlockedComposer.onSendMessage()).toBe("message");
      expect(state.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environmentId: "secondary",
          threadId: workerId,
          text: "!direct Dictated direct",
        }),
      );

      setProjectLeadUnlocked(workerKey, false);
      state.draft.text = "After relock";
      expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
      expect(state.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environmentId: "secondary",
          threadId: leadId,
          dispatchMode: "queue",
          text: expect.stringMatching(/^Re: \[Worker task\]\(.*worker-thread.*\)\nAfter relock$/),
        }),
      );

      state.draft.text = "Approval redirect reply";
      expect(
        await useThreadComposerState(NO_SIDE_CHATS).onSendMessage(undefined, async () => true),
      ).toBe("message");
      expect(state.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environmentId: "secondary",
          threadId: workerId,
          text: "Approval redirect reply",
        }),
      );
    } finally {
      setProjectLeadUnlocked(workerKey, false);
      state.thread = previousThread;
    }
  });

  it("blocks missing or deleted PM sends visibly while keeping draft and attachments", async () => {
    const previousThread = state.thread;
    const leadId = ThreadId.make("missing-lead");
    const workerId = ThreadId.make("orphan-worker");
    const projectId = ProjectId.make("project");
    const workerKey = `secondary:${workerId}`;
    const worker = {
      id: workerId,
      environmentId: "secondary",
      projectId,
      title: "Orphan worker",
      archivedAt: null,
      deletedAt: null,
      delegatedFrom: { environmentId: "secondary", threadId: leadId, title: "Deleted PM" },
      lineage: { rootThreadId: workerId, parentThreadId: null, relationshipToParent: null },
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      runtime: null,
      latestRun: null,
    };
    const attachment: DraftComposerImageAttachment = {
      id: "img-1",
      type: "image",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 12,
      previewUri: "file:///shot.png",
      dataUrl: "data:image/png;base64,AA==",
    };
    state.grantedEnvironments.add("secondary");
    state.threadsById.set(workerId, worker);
    state.projectsById.set(projectId, {
      id: projectId,
      environmentId: "secondary",
      title: "Mobile",
      leadThreadId: leadId,
    });
    state.thread = worker;
    state.draft = {
      ...state.draft,
      text: "Check missing PM",
      attachments: [attachment],
    };
    setProjectLeadUnlocked(workerKey, false);

    try {
      expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBeNull();
      expect(state.enqueue).not.toHaveBeenCalled();
      expect(state.startTurn).not.toHaveBeenCalled();
      expect(state.clearDraft).not.toHaveBeenCalled();
      expect(state.draft.text).toBe("Check missing PM");
      expect(state.draft.attachments).toEqual([attachment]);
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[workerKey]?.message).toMatch(
        /lead thread is unavailable/i,
      );

      state.threadsById.set(leadId, {
        id: leadId,
        environmentId: "secondary",
        projectId,
        title: "Deleted PM",
        archivedAt: null,
        deletedAt: "2026-09-05T00:00:00.000Z",
        delegatedFrom: null,
        lineage: { rootThreadId: leadId, parentThreadId: null, relationshipToParent: null },
        modelSelection: { instanceId: "claude", model: "claude-opus-4-6" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        runtime: null,
        latestRun: null,
      });
      clearThreadComposerError(workerKey);
      expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBeNull();
      expect(state.enqueue).not.toHaveBeenCalled();
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[workerKey]?.message).toMatch(
        /lead thread is unavailable/i,
      );

      setProjectLeadUnlocked(workerKey, true);
      expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
      expect(state.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environmentId: "secondary",
          threadId: workerId,
          text: "!direct Check missing PM",
        }),
      );
    } finally {
      clearThreadComposerError(workerKey);
      setProjectLeadUnlocked(workerKey, false);
      state.thread = previousThread;
    }
  });

  it("routes explicit !direct messages while locked directly to the worker", async () => {
    const previousThread = state.thread;
    const leadId = ThreadId.make("lead-direct");
    const workerId = ThreadId.make("worker-direct");
    const projectId = ProjectId.make("project");
    const workerKey = `secondary:${workerId}`;
    const lead = {
      id: leadId,
      environmentId: "secondary",
      projectId,
      title: "Mobile PM",
      archivedAt: null,
      deletedAt: null,
      delegatedFrom: null,
      lineage: { rootThreadId: leadId, parentThreadId: null, relationshipToParent: null },
      modelSelection: { instanceId: "claude", model: "claude-opus-4-6" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      runtime: null,
      latestRun: null,
    };
    const worker = {
      id: workerId,
      environmentId: "secondary",
      projectId,
      title: "Worker task",
      archivedAt: null,
      deletedAt: null,
      delegatedFrom: { environmentId: "secondary", threadId: leadId, title: lead.title },
      lineage: { rootThreadId: workerId, parentThreadId: null, relationshipToParent: null },
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      runtime: null,
      latestRun: null,
    };
    state.grantedEnvironments.add("secondary");
    state.threadsById.set(leadId, lead);
    state.threadsById.set(workerId, worker);
    state.projectsById.set(projectId, {
      id: projectId,
      environmentId: "secondary",
      title: "Mobile",
      leadThreadId: leadId,
    });
    state.thread = worker;
    setProjectLeadUnlocked(workerKey, false);

    try {
      state.draft.text = "!direct Run the unit tests";
      expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
      expect(state.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environmentId: "secondary",
          threadId: workerId,
          text: "!direct Run the unit tests",
        }),
      );

      state.threadsById.delete(leadId);
      state.draft.text = "!direct Run even with deleted PM";
      expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
      expect(state.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environmentId: "secondary",
          threadId: workerId,
          text: "!direct Run even with deleted PM",
        }),
      );
    } finally {
      setProjectLeadUnlocked(workerKey, false);
      state.thread = previousThread;
    }
  });

  function setupCrossEnvironmentWorker() {
    const previousThread = state.thread;
    const leadId = ThreadId.make("remote-lead");
    const workerId = ThreadId.make("local-worker");
    const leadProjectId = ProjectId.make("remote-project");
    const workerProjectId = ProjectId.make("worker-project");
    const workerKey = `secondary:${workerId}`;
    const lead = {
      id: leadId,
      environmentId: "primary",
      projectId: leadProjectId,
      title: "Remote PM",
      archivedAt: null,
      deletedAt: null,
      delegatedFrom: null,
      lineage: { rootThreadId: leadId, parentThreadId: null, relationshipToParent: null },
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      runtime: null,
      latestRun: null,
    };
    const worker = {
      id: workerId,
      environmentId: "secondary",
      projectId: workerProjectId,
      title: "Remote worker",
      archivedAt: null,
      deletedAt: null,
      delegatedFrom: { environmentId: "primary", threadId: leadId, title: lead.title },
      lineage: { rootThreadId: workerId, parentThreadId: null, relationshipToParent: null },
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      runtime: null,
      latestRun: null,
    };
    const attachment: DraftComposerImageAttachment = {
      id: "img-remote",
      type: "image",
      name: "remote.png",
      mimeType: "image/png",
      sizeBytes: 12,
      previewUri: "file:///remote.png",
      dataUrl: "data:image/png;base64,AA==",
    };
    state.threadsById.set(leadId, lead);
    state.threadsById.set(workerId, worker);
    state.projectsById.set(leadProjectId, {
      id: leadProjectId,
      environmentId: "primary",
      title: "Remote",
      leadThreadId: leadId,
    });
    state.thread = worker;
    state.draft = {
      ...state.draft,
      text: "Status for remote PM",
      attachments: [attachment],
    };
    setProjectLeadUnlocked(workerKey, false);
    return {
      leadId,
      workerKey,
      attachment,
      [Symbol.dispose]() {
        clearThreadComposerError(workerKey);
        setProjectLeadUnlocked(workerKey, false);
        state.thread = previousThread;
      },
    };
  }

  it("handles cross-environment PM grants, failures, and verified delivery consistently", async () => {
    using scenario = setupCrossEnvironmentWorker();
    const { leadId, workerKey, attachment } = scenario;
    state.grantedEnvironments = new Set(["secondary"]);
    expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.startTurn).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.draft.text).toBe("Status for remote PM");
    expect(state.draft.attachments).toEqual([attachment]);
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[workerKey]?.message).toMatch(
      /cannot change threads/i,
    );

    state.grantedEnvironments.add("primary");
    state.remoteRuntimes.set("primary", {
      connectionState: "disconnected",
      serverConfig: state.serverConfig,
    });
    clearThreadComposerError(workerKey);
    expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBeNull();
    expect(state.startTurn).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[workerKey]?.message).toMatch(
      /not connected/i,
    );

    state.remoteRuntimes.set("primary", {
      connectionState: "connected",
      serverConfig: state.serverConfig,
    });
    state.startTurn.mockResolvedValueOnce(AsyncResult.fail(new Error("Lead rejected")));
    state.clearDraft.mockImplementationOnce(() => {
      state.draft = { ...state.draft, text: "", attachments: [], context: undefined };
    });
    clearThreadComposerError(workerKey);
    expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).toHaveBeenCalledTimes(1);
    expect(state.holdDraft).toHaveBeenCalledWith(
      workerKey,
      expect.objectContaining({
        text: "Status for remote PM",
        attachments: [attachment],
        runtimeMode: undefined,
      }),
      state.thread.runtimeMode,
    );
    expect(state.finishDraft).toHaveBeenCalledExactlyOnceWith(true);
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[workerKey]?.message).toContain(
      "Lead rejected",
    );

    state.draft = { ...state.draft, text: "Status for remote PM", attachments: [attachment] };
    state.startTurn.mockResolvedValueOnce(AsyncResult.success(undefined));
    expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
    expect(state.startTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environmentId: "primary",
        input: expect.objectContaining({
          threadId: leadId,
          dispatchMode: "queue",
          message: expect.objectContaining({
            text: expect.stringMatching(
              /^Re: \[Remote worker\]\(.*local-worker.*\)\nStatus for remote PM$/,
            ),
          }),
        }),
      }),
    );
    expect(state.clearDraft).toHaveBeenCalledTimes(2);
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[workerKey]).toBeUndefined();
  });

  it("restores the worker draft when its remote PM is reassigned during upload", async () => {
    using scenario = setupCrossEnvironmentWorker();
    const { workerKey, attachment } = scenario;
    const started = Promise.withResolvers<void>();
    const uploaded = Promise.withResolvers<void>();
    vi.mocked(prepareTurnAttachments).mockReturnValueOnce(
      Effect.promise(async () => {
        started.resolve();
        await uploaded.promise;
        return {
          status: "ready" as const,
          attachments: [],
          draftAttachments: [attachment],
          pendingAttachmentIds: [],
        };
      }),
    );
    const sending = useThreadComposerState(NO_SIDE_CHATS).onSendMessage();
    await started.promise;
    state.projectsById.set("remote-project", {
      id: "remote-project",
      environmentId: "primary",
      leadThreadId: "new-pm",
    });
    uploaded.resolve();
    expect(await sending).toBeNull();
    expect(state.startTurn).not.toHaveBeenCalled();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.holdDraft).toHaveBeenCalledWith(
      workerKey,
      expect.objectContaining({ text: "Status for remote PM", attachments: [attachment] }),
      state.thread.runtimeMode,
    );
    expect(state.finishDraft).toHaveBeenCalledExactlyOnceWith(true);
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[workerKey]?.message).toMatch(
      /lead thread is unavailable/i,
    );
  });

  it("keeps edits made while a remote PM send is awaiting acknowledgement", async () => {
    using scenario = setupCrossEnvironmentWorker();
    const { attachment } = scenario;
    const nextAttachment = { ...attachment, id: "next-image" };
    state.clearDraft.mockImplementationOnce(() => {
      state.draft = { ...state.draft, text: "", attachments: [], context: undefined };
    });
    state.startTurn.mockImplementationOnce(async () => {
      expect(state.finishDraft).not.toHaveBeenCalled();
      state.draft = { ...state.draft, text: "Next draft", attachments: [nextAttachment] };
      return AsyncResult.success(undefined);
    });
    expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
    expect(state.draft.text).toBe("Next draft");
    expect(state.draft.attachments).toEqual([nextAttachment]);
    expect(state.finishDraft).toHaveBeenCalledExactlyOnceWith(false);
    expect(state.finishDraft).toHaveBeenCalledBefore(state.flushDrafts);
    expect(state.startTurn).toHaveBeenCalledTimes(1);
    expect(state.enqueue).not.toHaveBeenCalled();
  });
});
