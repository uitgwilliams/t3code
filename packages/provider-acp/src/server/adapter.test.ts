import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";

import { McpServerName } from "@t3tools/contracts/agentTools";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  defaultAcpInitializeResult,
  makeFakeAcpRuntime,
  type FakeAcpRuntimeAttachment,
  type FakeAcpRuntimeController,
} from "../testing.ts";
import {
  AcpProviderCapabilities,
  acpMcpContext,
  acpUnnamedTextEndsInsideCode,
  makeAcpAdapter,
} from "./adapter.ts";

const FIXED_TIME = DateTime.makeUnsafe("2026-03-24T00:00:00.000Z");

const layerAcpTestHost = Layer.effect(
  ProviderHost.ProviderHost,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-adapter-test-" });
    const stateDir = `${baseDir}/state`;
    const attachmentsDir = `${baseDir}/attachments`;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });
    return ProviderHost.ProviderHost.of({
      paths: {
        cwd: baseDir,
        baseDir,
        stateDir,
        providerStatusCacheDir: `${stateDir}/status`,
        attachmentsDir,
      },
      settings: {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: () => Effect.succeed(false),
      resolveAttachmentPath: () => null,
      credentials: (namespace, bindingId) =>
        Effect.succeed({
          binding: { owner: "t3", key: `${namespace}:${bindingId}` },
          get: Effect.succeedNone,
          set: () => Effect.void,
          remove: Effect.void,
        }),
      compatibility: () => Effect.undefined,
    });
  }),
);

const layerAcpTest = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerAcpTestHost,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("ACP project lead prompt suggestions", () => {
  const driver = ProviderDriverKind.make("acp-test");
  const instanceId = ProviderInstanceId.make("acp-test");
  const modelSelection = { instanceId, model: "default" } as const;
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });

  const openAcpSuggestionSession = Effect.fn("AcpPromptSuggestionsTest.openSession")(function* (
    label: string,
    initialTurnAllowsPromptSuggestions: boolean,
    explicitThreadId?: ThreadId,
  ) {
    const runtimeInputs: Array<FakeAcpRuntimeAttachment> = [];
    const controllers: Array<FakeAcpRuntimeController> = [];
    const adapter = yield* makeAcpAdapter({
      instanceId,
      selfInvocation: { command: process.execPath, entrypoint: undefined },
      flavor: {
        driver,
        capabilities: AcpProviderCapabilities,
        makeRuntime: (runtimeInput) =>
          Effect.gen(function* () {
            runtimeInputs.push(runtimeInput);
            const fake = yield* makeFakeAcpRuntime({
              sessionId: `acp-session-${label}`,
              initializeResult: defaultAcpInitializeResult({
                protocolVersion: 2,
                agentCapabilities: {
                  loadSession: true,
                  sessionCapabilities: { resume: {}, fork: {}, close: {} },
                  promptCapabilities: { image: false, audio: false, embeddedContext: true },
                },
              }),
              onPrompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
            });
            controllers.push(fake.controller);
            yield* Effect.addFinalizer(() => fake.controller.close());
            return fake.attach(runtimeInput);
          }),
      },
    });

    const threadId = explicitThreadId ?? ThreadId.make(`thread-acp-${label}`);
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-${label}`),
      modelSelection,
      runtimePolicy,
      initialTurnAllowsPromptSuggestions,
      promptSuggestions: Effect.succeed(true),
    });
    const recorded = yield* Ref.make<ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>>([]);
    const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
    yield* session.events.pipe(
      Stream.runForEach((event) =>
        Ref.update(recorded, (list) => [...list, event]).pipe(
          Effect.andThen(Queue.offer(eventQueue, event)),
        ),
      ),
      Effect.forkScoped,
    );
    const providerThread = yield* session.ensureThread({
      threadId,
      title: `ACP ${label}`,
      modelSelection,
      runtimePolicy,
    });
    const awaitEvent = <T extends ProviderAdapter.ProviderAdapterEvent["type"]>(
      type: T,
      pred: (
        event: Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: T }>,
      ) => boolean = () => true,
    ) =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(eventQueue);
          if (event.type === type) {
            const typed = event as Extract<
              ProviderAdapter.ProviderAdapterEvent,
              { readonly type: T }
            >;
            if (pred(typed)) return typed;
          }
        }
      });

    let ordinal = 0;
    const runTurn = (
      text: string,
      opts: {
        readonly isProjectLead?: boolean;
        readonly delegated?: boolean;
      } = {},
    ) =>
      Effect.gen(function* () {
        ordinal += 1;
        const runId = RunId.make(`run:acp:${label}:${ordinal}`);
        const parentId = ThreadId.make("thread-acp-lead-parent");
        const appThread: OrchestrationV2AppThread = {
          id: threadId,
          projectId: ProjectId.make("project:acp"),
          title: `ACP ${label}`,
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: runtimePolicy.runtimeMode,
          interactionMode: runtimePolicy.interactionMode,
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: opts.delegated
            ? {
                parentThreadId: parentId,
                relationshipToParent: "subagent",
                rootThreadId: parentId,
              }
            : {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
          ...(opts.delegated
            ? {
                delegatedFrom: {
                  environmentId: EnvironmentId.make("env:local"),
                  threadId: parentId,
                  title: "Project lead",
                },
              }
            : {}),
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
        };
        const turnInput: ProviderAdapter.ProviderAdapterTurnInput = {
          appThread,
          ...(opts.isProjectLead === undefined ? {} : { isProjectLead: opts.isProjectLead }),
          threadId,
          runId,
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`attempt:acp:${label}:${ordinal}`),
          rootNodeId: NodeId.make(`node:acp:${label}:${ordinal}`),
          providerThread,
          message: {
            messageId: MessageId.make(`msg:acp:${label}:${ordinal}`),
            text,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        };
        yield* session.startTurn(turnInput);
        yield* awaitEvent("turn.terminal", (e) => e.runOrdinal === ordinal);
        return turnInput;
      });

    const emitSuggestion = (text: string) => {
      const ctrl = controllers[0]!;
      return ctrl.emitSessionUpdate({
        sessionUpdate: "prompt_suggestions_update",
        suggestions: [
          {
            prompt: [{ type: "text", text } satisfies EffectAcpSchema.ContentBlock],
          },
        ],
      });
    };

    const suggestions = () =>
      Ref.get(recorded).pipe(
        Effect.map((list) =>
          list.flatMap((event) => (event.type === "prompt_suggestion.updated" ? [event] : [])),
        ),
      );

    return {
      runtimeInputs,
      runTurn,
      emitSuggestion,
      awaitEvent,
      suggestions,
    };
  });

  it.effect(
    "never asks for the ACP capability when opened as lead and asks for it again when a former lead's session reopens",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-acp-lead-reopen");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const leadOpen = yield* openAcpSuggestionSession("lead-open", false, threadId);
            assert.isUndefined(
              leadOpen.runtimeInputs[0]?.clientCapabilities?.session?.promptSuggestions,
            );
            yield* leadOpen.runTurn("Coordinate the team.", { isProjectLead: true });
            yield* leadOpen.emitSuggestion("should not be offered");
            // Demotion while this session stays open does not renegotiate or reopen.
            yield* leadOpen.runTurn("Demoted while session stays open.", { isProjectLead: false });
            yield* leadOpen.emitSuggestion("still suppressed until session reopens");
            yield* leadOpen.runTurn("Drain turn.", { isProjectLead: false });
            assert.lengthOf(leadOpen.runtimeInputs, 1);
            assert.isEmpty(yield* leadOpen.suggestions());
          }),
        );

        // Reopening the former lead's session asks for the capability again and offers suggestions.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const reopened = yield* openAcpSuggestionSession("lead-reopened", true, threadId);
            assert.deepEqual(reopened.runtimeInputs[0]?.clientCapabilities?.session, {
              promptSuggestions: {},
            });
            const formerLeadTurn = yield* reopened.runTurn("Back to coding.", {
              isProjectLead: false,
            });
            yield* reopened.emitSuggestion("run check changed");
            const offered = yield* reopened.awaitEvent(
              "prompt_suggestion.updated",
              (e) => e.runId === formerLeadTurn.runId,
            );
            assert.equal(offered.text, "run check changed");
            assert.deepEqual(
              (yield* reopened.suggestions()).map((e) => e.text),
              ["run check changed"],
            );
          }),
        );
      }).pipe(Effect.provide(layerAcpTest)),
  );

  it.effect(
    "hides suggestions after live promotion and for delegated turns without reopening an active ACP session",
    () =>
      Effect.gen(function* () {
        const live = yield* openAcpSuggestionSession("live", true);
        assert.deepEqual(live.runtimeInputs[0]?.clientCapabilities?.session, {
          promptSuggestions: {},
        });

        const ordinary = yield* live.runTurn("Add a helper.", { isProjectLead: false });
        yield* live.emitSuggestion("add unit tests");
        const offeredOrdinary = yield* live.awaitEvent(
          "prompt_suggestion.updated",
          (e) => e.runId === ordinary.runId,
        );
        assert.equal(offeredOrdinary.text, "add unit tests");

        // Promoted to lead in this live session: agent is not reopened, and any emitted suggestion is hidden.
        yield* live.runTurn("Triage worker updates.", { isProjectLead: true });
        yield* live.emitSuggestion("lead suggestion must drop");

        // Delegated child: hidden.
        yield* live.runTurn("Run the build.", { isProjectLead: false, delegated: true });
        yield* live.emitSuggestion("delegated suggestion must drop");

        // Unreadable lead (omitted isProjectLead): default behavior.
        const unreadable = yield* live.runTurn("Check the diff.");
        yield* live.emitSuggestion("commit the change");
        const offeredUnreadable = yield* live.awaitEvent(
          "prompt_suggestion.updated",
          (e) => e.runId === unreadable.runId,
        );
        assert.equal(offeredUnreadable.text, "commit the change");

        assert.lengthOf(live.runtimeInputs, 1);
        assert.deepEqual(
          (yield* live.suggestions()).map((e) => e.text),
          ["add unit tests", "commit the change"],
        );
      }).pipe(Effect.scoped, Effect.provide(layerAcpTest)),
  );
});
