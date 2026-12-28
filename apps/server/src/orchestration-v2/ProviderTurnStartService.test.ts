import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { canSuggestPrompt } from "@t3tools/provider-core/server/promptSuggestion";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import { StepFailed } from "../../testkit/story/Report.ts";
import type { Step } from "../../testkit/story/Step.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { resolveIsProjectLead, withTurnProjectLead } from "./ProviderTurnStartService.ts";

const FIXED_ISO = "2026-03-24T00:00:00.000Z";
const FIXED_TIME = DateTime.makeUnsafe(FIXED_ISO);

const layerProjectStore = ProjectStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeServices.layer),
);

const createProject = Effect.fn("ProviderTurnStartService.test.createProject")(function* (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly leadThreadId?: ThreadId | null;
}) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: input.projectId,
    sequence: 1,
    occurredAt: FIXED_ISO,
    eventId: EventId.make(`event:project-created:${input.projectId}`),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId: input.projectId,
      title: input.title,
      workspaceRoot: input.workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: FIXED_ISO,
      updatedAt: FIXED_ISO,
    },
  });
  if (input.leadThreadId !== undefined) {
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: input.projectId,
      sequence: 2,
      occurredAt: FIXED_ISO,
      eventId: EventId.make(
        `event:project-lead:${input.projectId}:${input.leadThreadId ?? "none"}`,
      ),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.meta-updated",
      payload: {
        projectId: input.projectId,
        leadThreadId: input.leadThreadId,
        updatedAt: FIXED_ISO,
      },
    });
  }
});

const updateProjectLead = Effect.fn("ProviderTurnStartService.test.updateProjectLead")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly sequence: number;
    readonly leadThreadId: ThreadId | null;
  }) {
    const projects = yield* ProjectStore.ProjectStoreV2;
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: input.projectId,
      sequence: input.sequence,
      occurredAt: FIXED_ISO,
      eventId: EventId.make(`event:project-lead:${input.projectId}:${input.sequence}`),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.meta-updated",
      payload: {
        projectId: input.projectId,
        leadThreadId: input.leadThreadId,
        updatedAt: FIXED_ISO,
      },
    });
  },
);

function makeThread(
  overrides: Partial<OrchestrationV2AppThread> & {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
  },
): OrchestrationV2AppThread {
  const instanceId = ProviderInstanceId.make("codex");
  return {
    title: "Thread",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: overrides.id,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

const humanMessage = {
  messageId: MessageId.make("message:human"),
  text: "Check the failing test.",
  attachments: [],
  createdBy: "user" as const,
  creationSource: "web" as const,
};

describe("ProviderTurnStartService recovery", () => {
  const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };
  const story = Story.make({
    name: "merge-back-start-retry",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex", scriptResumeThread: true },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect.each([
    { scenario: "one refusal", refusals: 1 },
    { scenario: "two refusals", refusals: 2 },
    { scenario: "an accepted return", refusals: 0 },
    { scenario: "rollback of the merge-back turn", refusals: 1, rollback: true },
    { scenario: "a user fresh start after refusal", refusals: 1, fresh: true },
    { scenario: "a lost response to an offered prompt", refusals: 0, ambiguous: true },
  ])(
    "preserves the merge-back delivery boundary after $scenario",
    ({ refusals, rollback, fresh, ambiguous }) => {
      const parent = Thread.ref("merge-back-parent");
      const side = Thread.ref("merge-back-side");
      const recoveredPrompt = rollback
        ? /^(?![\s\S]*MERGED_FINDING)(?=[\s\S]*PARENT_FINDING)(?=[\s\S]*OTHER_PROVIDER_FINDING)[\s\S]*User message:\nBack on Codex \d+$/
        : /^(?![\s\S]*MERGED_FINDING[\s\S]*MERGED_FINDING)(?=[\s\S]*PARENT_FINDING)(?=[\s\S]*OTHER_PROVIDER_FINDING)[\s\S]*MERGED_FINDING[\s\S]*User message:\nBack on Codex \d+$/;
      const replacementNative = /:fresh-1$/;
      const refused = Provider.startError("Prompt refused", { refusedBeforePrompt: true });
      const startOnReplacement = Story.call(codex.startTurn, {
        threadId: parent,
        nativeThreadId: replacementNative,
        text: recoveredPrompt,
      });
      const loseResponseAfterOffer: Step = {
        _tag: "Answer",
        op: codex.startTurn,
        summary: "offer the prompt and lose its response",
        answer: (calls) =>
          Effect.gen(function* () {
            const call = calls.pending().find((call) => call.op === "startTurn" && call.checked);
            const offer = call?.op === "startTurn" ? call.view.raw.onPromptOffer : undefined;
            if (offer === undefined)
              return yield* new StepFailed({ message: "No prompt to offer" });
            yield* Effect.orDie(offer);
            yield* calls.answer(codex.startTurn, (view) =>
              Exit.fail(Provider.startError("Lost the response")(view)),
            );
          }),
      };
      return story(
        Story.runningTurn(parent, "Investigate"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_FINDING")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "Check the detail")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(side, /Check the detail$/),
        Story.emit(Provider.assistantMessage(side, "MERGED_FINDING")),
        Story.emit(Provider.turnCompleted(side)),
        Story.when(Thread.mergeBack(side, parent)),
        Story.when(Thread.send(parent, "Apply the findings")),
        Story.turnStarts(parent, /MERGED_FINDING[\s\S]*Apply the findings$/),
        Story.emit(Provider.turnCompleted(parent)),

        rollback
          ? [
              Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
              Story.call(codex.rollbackThread, { threadId: parent }),
              Story.succeed(codex.rollbackThread),
              Story.runs(parent, ["completed", "rolled_back"]),
            ]
          : [],

        Story.when(Thread.switchProvider(parent, claudeModel)),
        Story.when(Thread.send(parent, "Check another approach")),
        Story.call(codex.unloadThread, { threadId: parent }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(parent, /Check another approach$/, { provider: claude }),
        Story.emit(Provider.assistantMessage(parent, "OTHER_PROVIDER_FINDING")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.switchProvider(parent, codexModel)),
        Story.when(Thread.send(parent, "Back on Codex 0")),
        Story.call(claude.unloadThread, { threadId: parent }),
        Story.succeed(claude.unloadThread),
        Story.call(codex.resumeThread, { threadId: parent }),
        Story.fail(
          codex.resumeThread,
          (call) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: call.driver,
              detail: "Cannot load the old native session",
            }),
        ),
        ...Array.from({ length: refusals }, (_, index) => [
          startOnReplacement,
          Story.fail(codex.startTurn, refused),
          ...(fresh
            ? []
            : [
                Story.when(Thread.send(parent, `Back on Codex ${index + 1}`)),
                Story.call(codex.resumeThread, {
                  threadId: parent,
                  nativeThreadId: replacementNative,
                }),
                Story.succeed(codex.resumeThread),
              ]),
        ]),
        ...(fresh
          ? [
              Story.when(Thread.send(parent, "Fresh start", { freshContext: true })),
              Story.turnStarts(parent, "Fresh start", { provider: codex }),
            ]
          : ambiguous
            ? [
                startOnReplacement,
                loseResponseAfterOffer,
                Story.projection(parent, ({ contextHandoffs }) => {
                  const merge = contextHandoffs.find(
                    (handoff) => handoff.strategy === "fork_delta_summary",
                  );
                  assert.equal(merge?.delivery?.status, "pending");
                  assert.match(merge?.delivery?.nativeThreadId ?? "", replacementNative);
                }),
                Story.when(Thread.send(parent, "Back on Codex 1")),
                Story.call(codex.startTurn, {
                  threadId: parent,
                  nativeThreadId: /:fresh-2$/,
                  text: recoveredPrompt,
                }),
                Story.events(parent, (events) => {
                  assert.isTrue(
                    events.some(
                      (event) =>
                        event.type === "provider-thread.updated" &&
                        replacementNative.test(event.payload.nativeThreadRef?.nativeId ?? "") &&
                        event.payload.status === "error",
                    ),
                  );
                }),
                Story.succeed(codex.startTurn),
                Story.emit(Provider.turnRunning(parent)),
              ]
            : [
                startOnReplacement,
                Story.succeed(codex.startTurn),
                Story.emit(Provider.turnRunning(parent)),
                Story.emit(Provider.turnCompleted(parent)),
                Story.when(Thread.send(parent, "Ordinary follow-up")),
                Story.call(codex.startTurn, {
                  threadId: parent,
                  nativeThreadId: replacementNative,
                  text: "Ordinary follow-up",
                }),
                Story.fail(codex.startTurn, refused),
                Story.when(Thread.send(parent, "Retry the follow-up")),
                Story.call(codex.resumeThread, {
                  threadId: parent,
                  nativeThreadId: replacementNative,
                }),
                Story.succeed(codex.resumeThread),
                Story.call(codex.startTurn, {
                  threadId: parent,
                  nativeThreadId: replacementNative,
                  text: /^(?![\s\S]*MERGED_FINDING)[\s\S]*Retry the follow-up$/,
                }),
                Story.succeed(codex.startTurn),
                Story.emit(Provider.turnRunning(parent)),
              ]),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );
});

describe("resolveIsProjectLead", () => {
  it.effect(
    "matches only the thread's own project's stored leadThreadId and handles near misses and lead changes",
    () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const projectA = ProjectId.make("project:alpha");
        const projectB = ProjectId.make("project:beta");
        const leadA = ThreadId.make("thread:lead-a");
        const ordinaryA = ThreadId.make("thread:ordinary-a");
        const delegatedChildA = ThreadId.make("thread:child-a");
        const foreignLeadInA = ThreadId.make("thread:lead-b-in-a");
        const titleOnlyPm = ThreadId.make("thread:title-pm");

        yield* createProject({
          projectId: projectA,
          title: "Alpha",
          workspaceRoot: "/workspace/alpha",
          leadThreadId: leadA,
        });
        yield* createProject({
          projectId: projectB,
          title: "Beta",
          workspaceRoot: "/workspace/beta",
          leadThreadId: foreignLeadInA,
        });

        const leadThread = makeThread({ id: leadA, projectId: projectA, title: "Alpha" });
        const ordinaryThread = makeThread({
          id: ordinaryA,
          projectId: projectA,
          title: "Feature work",
        });
        const delegatedChildThread = makeThread({
          id: delegatedChildA,
          projectId: projectA,
          title: "Delegated worker",
          lineage: {
            parentThreadId: leadA,
            relationshipToParent: "subagent",
            rootThreadId: leadA,
          },
          delegatedFrom: {
            environmentId: EnvironmentId.make("env:local"),
            threadId: leadA,
            title: "Alpha",
          },
        });
        const foreignLeadThread = makeThread({
          id: foreignLeadInA,
          projectId: projectA,
          title: "Lead of Beta",
        });
        const titleOnlyPmThread = makeThread({
          id: titleOnlyPm,
          projectId: projectA,
          title: "PM - Project Manager",
        });

        // Registered lead of its own project.
        const isLead = yield* resolveIsProjectLead(projects, leadThread);
        assert.isTrue(isLead);
        assert.isFalse(
          canSuggestPrompt({ appThread: leadThread, isProjectLead: isLead, message: humanMessage }),
        );

        // Near miss 1: ordinary thread in the same project.
        const isOrdinaryLead = yield* resolveIsProjectLead(projects, ordinaryThread);
        assert.isFalse(isOrdinaryLead);
        assert.isTrue(
          canSuggestPrompt({
            appThread: ordinaryThread,
            isProjectLead: isOrdinaryLead,
            message: humanMessage,
          }),
        );

        // Near miss 2: delegated child of the lead in the same project.
        const isChildLead = yield* resolveIsProjectLead(projects, delegatedChildThread);
        assert.isFalse(isChildLead);
        assert.isFalse(
          canSuggestPrompt({
            appThread: delegatedChildThread,
            isProjectLead: isChildLead,
            message: humanMessage,
          }),
        );

        // Near miss 3: lead of another project whose own project has a different lead.
        const isForeignLead = yield* resolveIsProjectLead(projects, foreignLeadThread);
        assert.isFalse(isForeignLead);
        assert.isTrue(
          canSuggestPrompt({
            appThread: foreignLeadThread,
            isProjectLead: isForeignLead,
            message: humanMessage,
          }),
        );

        // Thread title alone never marks a thread as lead.
        const isTitleOnlyLead = yield* resolveIsProjectLead(projects, titleOnlyPmThread);
        assert.isFalse(isTitleOnlyLead);
        assert.isTrue(
          canSuggestPrompt({
            appThread: titleOnlyPmThread,
            isProjectLead: isTitleOnlyLead,
            message: humanMessage,
          }),
        );

        // Thread stops being lead: the next turn start read sees false without a server restart.
        yield* updateProjectLead({ projectId: projectA, sequence: 3, leadThreadId: null });
        const formerLead = yield* resolveIsProjectLead(projects, leadThread);
        assert.isFalse(formerLead);
        assert.isTrue(
          canSuggestPrompt({
            appThread: leadThread,
            isProjectLead: formerLead,
            message: humanMessage,
          }),
        );

        // Another thread becomes lead and is picked up on its next turn start.
        yield* updateProjectLead({ projectId: projectA, sequence: 4, leadThreadId: ordinaryA });
        assert.isTrue(yield* resolveIsProjectLead(projects, ordinaryThread));
        assert.isFalse(yield* resolveIsProjectLead(projects, leadThread));

        // Missing project falls back to false without failing.
        const orphanThread = makeThread({
          id: ThreadId.make("thread:orphan"),
          projectId: ProjectId.make("project:missing"),
        });
        assert.isFalse(yield* resolveIsProjectLead(projects, orphanThread));
      }).pipe(Effect.provide(layerProjectStore)),
  );

  it.effect(
    "falls back to false on a typed ProjectStoreV2Error without hiding defects or interrupts",
    () =>
      Effect.gen(function* () {
        const thread = makeThread({
          id: ThreadId.make("thread:lead-unreadable"),
          projectId: ProjectId.make("project:unreadable"),
        });
        const unreadableProjects: Pick<ProjectStore.ProjectStoreV2["Service"], "get"> = {
          get: () =>
            Effect.fail(
              new ProjectStore.ProjectStoreV2Error({
                operation: "get",
                cause: new Error("database locked"),
              }),
            ),
        };
        const isLead = yield* resolveIsProjectLead(unreadableProjects, thread);
        assert.isFalse(isLead);
        assert.isTrue(
          canSuggestPrompt({ appThread: thread, isProjectLead: isLead, message: humanMessage }),
        );

        const defect = new Error("unexpected project store defect");
        const defectExit = yield* Effect.exit(
          resolveIsProjectLead({ get: () => Effect.die(defect) }, thread),
        );
        assert.isTrue(Exit.isFailure(defectExit));
        if (Exit.isFailure(defectExit)) {
          assert.isTrue(Cause.hasDies(defectExit.cause));
          assert.strictEqual(Cause.squash(defectExit.cause), defect);
        }

        const interruptExit = yield* Effect.exit(
          resolveIsProjectLead({ get: () => Effect.interrupt }, thread),
        );
        assert.isTrue(Exit.isFailure(interruptExit));
        if (Exit.isFailure(interruptExit)) {
          assert.isTrue(Cause.hasInterruptsOnly(interruptExit.cause));
        }
      }),
  );
});

describe("withTurnProjectLead", () => {
  it.effect("attaches isProjectLead across startTurn, resumeTurn, and compactThread", () =>
    Effect.gen(function* () {
      const seenStart: Array<boolean | undefined> = [];
      const seenResume: Array<boolean | undefined> = [];
      const seenCompact: Array<boolean | undefined> = [];
      const driver = ProviderDriverKind.make("codex");
      const instanceId = ProviderInstanceId.make("codex");
      const threadId = ThreadId.make("thread:lead");
      const appThread = makeThread({ id: threadId, projectId: ProjectId.make("project:alpha") });
      const providerThread: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("provider-thread:lead"),
        driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      };
      const baseSession = {
        driver,
        providerSession: {
          id: ProviderSessionId.make("session:1"),
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          capabilities:
            {} as ProviderAdapter.ProviderAdapterSessionRuntime["providerSession"]["capabilities"],
          createdAt: FIXED_TIME,
          updatedAt: FIXED_TIME,
        },
        events: Stream.empty,
        ensureThread: () => Effect.succeed(providerThread),
        startTurn: (input: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.sync(() => {
            seenStart.push(input.isProjectLead);
          }),
        resumeTurn: (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
          Effect.sync(() => {
            seenResume.push(input.isProjectLead);
          }),
        compactThread: (input: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.sync(() => {
            seenCompact.push(input.isProjectLead);
          }),
        steerTurn: () => Effect.void,
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        close: Effect.void,
      } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;

      const baseTurnInput: ProviderAdapter.ProviderAdapterTurnInput = {
        appThread,
        threadId,
        runId: RunId.make("run:1"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt:1"),
        rootNodeId: NodeId.make("node:1"),
        providerThread,
        message: humanMessage,
        modelSelection: appThread.modelSelection,
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
        },
      };
      const { message: _msg, ...resumeBase } = baseTurnInput;

      const leadSession = withTurnProjectLead(baseSession, true);
      yield* leadSession.startTurn(baseTurnInput);
      yield* leadSession.resumeTurn!({ ...resumeBase, messageId: humanMessage.messageId });
      yield* leadSession.compactThread!(baseTurnInput);

      const ordinarySession = withTurnProjectLead(baseSession, false);
      yield* ordinarySession.startTurn(baseTurnInput);
      yield* ordinarySession.resumeTurn!({ ...resumeBase, messageId: humanMessage.messageId });
      yield* ordinarySession.compactThread!(baseTurnInput);

      assert.deepEqual(seenStart, [true, false]);
      assert.deepEqual(seenResume, [true, false]);
      assert.deepEqual(seenCompact, [true, false]);
    }),
  );
});
