import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatImageAttachment,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  GitRefName,
  MessageId,
  NodeId,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type UserInputResponder,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { stableStringify } from "@t3tools/shared/relaySigning";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
} from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import { AnsweringClient } from "../../orchestration-v2/UserInputProvenance.ts";
import * as OrchestrationCommandReceipts from "../../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import { stableCommandId } from "../OrchestratorMcpService.ts";
import { dispatchFailure } from "../threadAccess.ts";
import * as ToolFailures from "../ToolFailures.ts";
import * as AttachmentHandlers from "./attachment/handlers.ts";
import { McpAttachmentInput } from "./attachment/input.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";

const environmentId = EnvironmentId.make("mcp-core-environment");
const threadId = ThreadId.make("mcp-core-thread");
const fullAccessThreadId = ThreadId.make("mcp-core-full-access-thread");

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const decodeMcpAttachmentInput = Schema.decodeUnknownEffect(McpAttachmentInput);
const decodeLegacyThreadList = Schema.decodeUnknownEffect(OrchestratorMcpThreadListResult);
const decodeThreadReadResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);

const scope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId,
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
  sessionId = "session-1",
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

interface CoreSupportOptions {
  readonly adapterRegistry?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly baseDir?: string;
  readonly databaseLayer?: Parameters<
    typeof McpToolkitSupport.makeMcpTestBaseLayer
  >[0] extends infer O
    ? O extends { readonly databaseLayer?: infer D }
      ? D
      : never
    : never;
  readonly prefix?: string;
  readonly seedThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly seedProjectId?: ProjectId;
  readonly wrapThreads?: (
    real: ThreadManagement.ThreadManagementService["Service"],
  ) => Partial<ThreadManagement.ThreadManagementService["Service"]>;
  readonly wrapScheduledTasks?: (
    real: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => Partial<ScheduledTaskService.ScheduledTaskService["Service"]>;
}

const seedThreadsLayer = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (shells.length === 0) return;
      const eventSink = yield* EventSink.EventSinkV2;
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = shells.flatMap((shell, index) => {
        const threadEvent: OrchestrationV2DomainEvent = {
          id: EventId.make(`seed:core:thread:${index}`),
          type: "thread.created",
          threadId: shell.id,
          occurredAt: shell.createdAt,
          payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
        };
        if (shell.activeRunId === null) return [threadEvent];
        const runEvent: OrchestrationV2DomainEvent = {
          id: EventId.make(`seed:core:run:${index}`),
          type: "run.created",
          threadId: shell.id,
          runId: shell.activeRunId,
          occurredAt: shell.createdAt,
          payload: {
            id: shell.activeRunId,
            threadId: shell.id,
            ordinal: 1,
            providerInstanceId: shell.providerInstanceId,
            modelSelection: shell.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`msg:core:${index}`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: shell.createdAt,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        };
        return [threadEvent, runEvent];
      });
      yield* eventSink.write({ events });
    }),
  );

const layerCoreSupport = (options: CoreSupportOptions = {}) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    ...(options.adapterRegistry ? { adapterRegistry: options.adapterRegistry } : {}),
    ...(options.baseDir === undefined ? {} : { baseDir: options.baseDir }),
    ...(options.databaseLayer === undefined ? {} : { databaseLayer: options.databaseLayer }),
    prefix: options.prefix ?? "t3-mcp-core-",
    name: "mcp-core",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSupport = Layer.merge(
    seedThreadsLayer(options.seedThreads ?? []),
    Layer.effectDiscard(
      options.seedProjectId === undefined
        ? Effect.void
        : McpToolkitSupport.seedProject(options.seedProjectId),
    ),
  ).pipe(Layer.provideMerge(layerBase));
  const layerThreads =
    options.wrapThreads === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              ...options.wrapThreads!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));
  const layerScheduledTasks =
    options.wrapScheduledTasks === undefined
      ? Layer.empty
      : Layer.effect(
          ScheduledTaskService.ScheduledTaskService,
          Effect.map(ScheduledTaskService.ScheduledTaskService, (real) =>
            ScheduledTaskService.ScheduledTaskService.of({
              ...real,
              ...options.wrapScheduledTasks!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  return Layer.mergeAll(
    layerSupport,
    layerThreads,
    layerScheduledTasks,
    DocumentText.layer.pipe(Layer.provide(layerSupport)),
    FetchHttpClient.layer,
  );
};

const layerThreadServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerThreadToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

const layerOrchestratorServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

it.effect("checks capability through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "t3_thread_organize")).toBe(true);
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities: new Set<never>(),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toMatchObject({ code: "capability_denied" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadServer({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
    ),
  ),
);

it.effect("an answered question reports already answered instead of not found", () => {
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  const requestId = RuntimeRequestId.make("answered-question");
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const respond = (id: string) =>
      server
        .callTool({
          name: "t3_pending_request",
          arguments: { action: "respond", requestId: id, answers: { size: "large" } },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    expect(declaredFailure(yield* respond(requestId))).toMatchObject({
      code: "invalid_request",
      message: "The user-input request was already answered.",
    });
    expect(declaredFailure(yield* respond("missing-question"))).toMatchObject({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [shell],
        wrapThreads: () => ({
          getThreadShell: () => Effect.succeed(shell),
          getProjectThreadRecords: () =>
            Effect.succeed({
              ...projection,
              runtimeRequests: [
                {
                  id: requestId,
                  nodeId: NodeId.make("root"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "resolved",
                  responseCapability: { type: "message" },
                  createdAt: shell.createdAt,
                  resolvedAt: shell.updatedAt,
                  answers: { size: "large" },
                },
              ],
              turnItems: [
                {
                  id: TurnItemId.make("answered-question-item"),
                  threadId,
                  runId: null,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 0,
                  status: "completed",
                  title: null,
                  startedAt: shell.createdAt,
                  completedAt: shell.updatedAt,
                  updatedAt: shell.updatedAt,
                  type: "user_input_request",
                  requestId,
                  questions: [],
                },
              ],
            }),
          dispatch: () => Effect.die("an answered question must not dispatch again"),
        }),
      }),
    ),
  );
});

it.effect("keeps option previews and records MCP responders", () => {
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  const requestId = RuntimeRequestId.make("previewed-question");
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  const responders: Array<UserInputResponder | undefined> = [];
  const questions = [
    {
      id: "post",
      header: "Review",
      question: "Post it?",
      options: [{ label: "Post", description: "Publish the draft", preview: "Full proposed text" }],
    },
  ];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_pending_request", arguments: { action: "read", requestId } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.structuredContent).toEqual({ requestId, questions });
    const callers = [
      {
        invocation: {
          ...scope,
          thread: { ...scope.thread, subagent: true },
        },
        responder: {
          authKind: "delegatedChild",
          sessionId: scope.thread.providerSessionId,
          threadId,
          agentOriginated: true,
        },
      },
      {
        invocation: {
          ...scope,
          thread: undefined,
          client: { sessionId: "outside-mcp", label: "Outside MCP", access: "full-access" },
        },
        responder: {
          authKind: "mcpClient",
          sessionId: "outside-mcp",
          sessionMethod: "bearer-access-token",
          agentOriginated: true,
        },
      },
    ] as const;
    const responses = yield* Effect.forEach(callers, ({ invocation }) =>
      server
        .callTool({
          name: "t3_pending_request",
          arguments: { action: "respond", threadId, requestId, answers: { post: "Post" } },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        ),
    );
    expect(responses.map((response) => response.structuredContent)).toEqual([
      { sequence: 1 },
      { sequence: 2 },
    ]);
    expect(responders).toEqual(callers.map(({ responder }) => responder));
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [shell],
        wrapThreads: () => ({
          getThreadShell: () => Effect.succeed(shell),
          dispatch: (command) =>
            Effect.gen(function* () {
              expect(command).toMatchObject({
                type: "runtime-request.respond",
                answers: { post: "Post" },
              });
              expect(command).not.toHaveProperty("answerSources");
              responders.push(yield* AnsweringClient);
              return { sequence: responders.length, storedEvents: [] };
            }),
          getProjectThreadRecords: () =>
            Effect.succeed({
              ...projection,
              runtimeRequests: [
                {
                  id: requestId,
                  nodeId: NodeId.make("root"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: shell.createdAt,
                  resolvedAt: null,
                },
              ],
              turnItems: [
                {
                  id: TurnItemId.make("previewed-question-item"),
                  threadId,
                  runId: null,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 0,
                  status: "running",
                  title: null,
                  startedAt: shell.createdAt,
                  completedAt: null,
                  updatedAt: shell.updatedAt,
                  type: "user_input_request",
                  requestId,
                  questions,
                },
              ],
            }),
        }),
      }),
    ),
  );
});

it("bounds public command rejections and redacts internal dispatch causes", () => {
  const command = { commandId: CommandId.make("mcp-core-command"), commandType: "thread.settle" };
  expect(
    dispatchFailure(new OrchestratorDispatchError({ ...command, cause: "🙂".repeat(1001) }))
      .message,
  ).toBe("🙂".repeat(1000));
  expect(
    dispatchFailure(
      new OrchestratorCommandRejectedError({ ...command, cause: "Run is not queued." }),
    ).message,
  ).toBe("Run is not queued.");
  const busy = new OrchestratorProviderSelectionBusyError({
    commandId: command.commandId,
    threadId,
  });
  expect(dispatchFailure(busy)).toMatchObject({ code: "invalid_request", message: busy.message });
  for (const cause of [
    undefined,
    "",
    new Error("private-storage-path"),
    { message: "private-storage-path" },
  ]) {
    expect(dispatchFailure(new OrchestratorDispatchError({ ...command, cause }))).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
    expect(
      dispatchFailure(new OrchestratorCommandRejectedError({ ...command, cause })),
    ).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
  }
  expect(
    dispatchFailure(new OrchestratorProjectionError({ threadId, cause: "private-storage-path" })),
  ).toMatchObject({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });
});

it.effect("returns an HTML render reference that Codex and Claude tool rows both carry", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "html_render",
        arguments: { html: "<p>Revenue</p>", title: "Revenue", height: 240 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const reference = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: result.structuredContent,
    });
    expect(reference).toMatchObject({ title: "Revenue", height: 240 });
    expect(
      htmlRenderFromToolItem({ toolName: "mcp__t3-code__html_render", output: result.content }),
    ).toEqual(reference);
    // Only a full-access thread may have the server read a file for it.
    const byPath = (name: string, caller: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name,
          arguments: {
            path: "/t3-missing-dir/revenue.html",
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          // html_preview reports failures as plain text, html_render as a declared failure.
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const fullAccess = { ...scope, thread: { ...scope.thread!, threadId: fullAccessThreadId } };
    for (const name of ["html_preview", "html_render"]) {
      expect(yield* byPath(name, scope), name).toContain("only full-access threads");
      expect(yield* byPath(name, fullAccess), name).toContain("does not exist");
    }
    // Inlining a local image is a read the server does for the caller as well, however the
    // reference is spelled.
    const withLocalImage = (
      name: string,
      caller: McpInvocationContext.McpInvocationScope,
      html: string,
    ) =>
      server
        .callTool({
          name,
          arguments: {
            html,
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const localImagePages = [
      '<img src="/t3-missing-dir/private.png">',
      '<p title="<head>">"/t3-missing-dir/private.png"</p>',
    ];
    for (const name of ["html_preview", "html_render"]) {
      for (const html of localImagePages) {
        expect(yield* withLocalImage(name, scope, html), `${name}: ${html}`).toContain(
          "Only full-access threads may pass a local image path",
        );
      }
    }
    expect(yield* withLocalImage("html_render", fullAccess, localImagePages[0]!)).toContain(
      "could not be read: /t3-missing-dir/private.png",
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(ThreadViewers.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-html-render-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                runtimeMode: "approval-required",
                activeRunId: RunId.make("mcp-core-run"),
              }),
              McpToolAccessTestkit.liveThreadShell(fullAccessThreadId, {
                runtimeMode: "full-access",
                activeRunId: RunId.make("mcp-core-full-run"),
              }),
            ],
          }),
        ),
      ),
    ),
  ),
);

it.effect("captures send_to_user results for providers that drop MCP outputs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const draft = "### Status\n\nAll checks passed.";
    const result = yield* server
      .callTool({ name: "send_to_user", arguments: { message: draft } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).not.toBe(true);
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toEqual(
      { sentMessage: draft },
    );
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toBe(
      undefined,
    );

    const invalid = yield* server
      .callTool({ name: "send_to_user", arguments: { message: "" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.flip,
      );
    expect(invalid).toMatchObject({ _tag: "InvalidParams" });
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: "" })).toEqual({
      isError: true,
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerMessageToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpProviderSessions.layer),
        Layer.provide(
          layerCoreSupport({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
        ),
      ),
    ),
  ),
);

it.effect("rejects an unknown organize target instead of archiving the calling thread", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const outcome = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "archive", threadIds: ["other-thread"] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.result,
      );
    expect(dispatched).toEqual([]);
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining('Unknown argument "threadIds"') },
    });
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("snoozes a thread indefinitely when an agent gives no wake time", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "snooze" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.content).toEqual([
      { type: "text", text: expect.not.stringContaining("snooze requires snoozedUntil") },
    ]);
    expect(dispatched).toMatchObject([
      { type: "thread.snooze", snoozedUntil: "9999-12-31T23:59:59.000Z" },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("keeps unexpected handler defects private through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: "Tool execution failed due to an internal server error." },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        wrapThreads: () => ({
          getThreadShell: () => Effect.die(new Error("private-storage-path")),
        }),
      }),
    ),
  ),
);

it("keeps MCP preference output allowlisted and Unicode-bounded", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    privateCredential: "must-not-escape",
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      customInstructions: "🙂".repeat(4001),
    },
  };
  const result = EnvironmentHandlers.preferences(settings);
  expect(result).not.toHaveProperty("privateCredential");
  expect(result).not.toHaveProperty("providers");
  expect(result.sourceControlWritingStyle).toMatchObject({
    customInstructions: "🙂".repeat(4000),
    truncated: true,
  });
});

it.effect("resolves reused attachment references from stored metadata", () =>
  Effect.gen(function* () {
    const stored = ChatImageAttachment.make({
      type: "image",
      id: "owned-image",
      name: "original.png",
      mimeType: "image/png",
      sizeBytes: 12,
      source: {
        kind: "snap-shot",
        capturedAt: "2026-09-10T00:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Test",
        accessibility: { format: "flat-text", text: "Stored context", truncated: false },
      },
    });
    const forged = yield* decodeMcpAttachmentInput({
      type: "image",
      id: stored.id,
      name: "changed.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 99,
    });
    const result = yield* AttachmentHandlers.resolveAttachmentReferences([forged], [stored]);
    expect(result).toEqual([stored]);
    const failure = yield* AttachmentHandlers.resolveAttachmentReferences(
      [{ ...forged, id: "other-image" }],
      [stored],
    ).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
  }),
);

it.effect(
  "a client caller targets any thread within its ceiling and cannot act as a thread",
  () => {
    const otherThreadId = ThreadId.make("other-project-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (
        name: string,
        args: Record<string, unknown>,
        invocation: McpInvocationContext.McpInvocationScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const untargeted = yield* call("t3_thread_organize", { action: "pin" }, clientScope("auto"));
      expect(declaredFailure(untargeted)).toMatchObject({ code: "target_required" });

      const pinned = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("auto"),
      );
      expect(pinned.isError).toBe(false);
      expect(pinned.structuredContent).toMatchObject({ sequence: expect.any(Number) });

      const aboveCeiling = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("approval-required"),
      );
      expect(declaredFailure(aboveCeiling)).toMatchObject({
        code: "runtime_mode_escalation_denied",
      });

      const forked = yield* call(
        "t3_thread_transfer",
        { action: "fork", sourcePoint: { type: "latest_stable" } },
        clientScope("auto"),
      );
      expect(declaredFailure(forked)).toMatchObject({ code: "target_required" });
    }).pipe(
      Effect.provide(
        layerThreadServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
              projectId: ProjectId.make("other-project"),
            },
          ],
        }),
      ),
    );
  },
);

it.effect("a read-only client reads threads and is refused every write before it runs", () => {
  const otherThreadId = ThreadId.make("other-project-thread");
  const dispatched: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("read-only"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const configuration = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
    });
    expect(configuration.isError).toBe(false);
    expect(configuration.structuredContent).toMatchObject({ runtimeMode: "auto" });

    const pinned = yield* call("t3_thread_organize", {
      action: "pin",
      threadId: otherThreadId,
    });
    expect(declaredFailure(pinned)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const configure = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    });
    expect(declaredFailure(configure)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const configureHandoff = yield* call("t3_thread_configure", {
      threadId: "other-project-thread",
      handoffTokenCap: 0,
    });
    expect(declaredFailure(configureHandoff)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
            projectId: ProjectId.make("other-project"),
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("configures and reads the handoff cap, validates it, and clears it", () => {
  const agentThreadId = ThreadId.make("agent-thread");
  let cap: number | null = null;
  const commands: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_thread_configure", arguments: { threadId: agentThreadId, ...args } })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("full-access"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    for (const value of [0, 3000, null]) {
      expect((yield* call({ handoffTokenCap: value })).isError).toBe(false);
      expect((yield* call({})).structuredContent).toMatchObject({ handoffTokenCap: value });
    }
    for (const value of [-1, 1.5]) {
      const result = yield* call({ handoffTokenCap: value }).pipe(Effect.result);
      expect(result._tag === "Failure" || result.success.isError).toBe(true);
    }
    expect(commands).toHaveLength(3);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(agentThreadId)],
        wrapThreads: (real) => ({
          getProjectThreadRecords: (...args) =>
            real.getProjectThreadRecords(...args).pipe(
              Effect.map((records) => ({
                ...records,
                thread: { ...records.thread, handoffTokenCap: cap },
              })),
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              cap = "handoffTokenCap" in command ? (command.handoffTokenCap ?? null) : null;
              return { sequence: 7, storedEvents: [] };
            }),
        }),
      }),
    ),
  );
});

it.effect("only a full-access client may change a thread's own agent mode", () => {
  const agentThreadId = ThreadId.make("agent-thread");
  const picks: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const configure = (access: "approval-required" | "full-access", mode: string) =>
      server
        .callTool({
          name: "t3_thread_configure",
          arguments: {
            threadId: agentThreadId,
            modelSelection: {
              instanceId: "acp-agent",
              model: "default",
              options: [{ id: "_t3/session-mode", value: mode }],
            },
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    expect(declaredFailure(yield* configure("approval-required", "yolo"))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(picks).toEqual([]);

    // The mode the thread already runs in can be sent again.
    expect((yield* configure("approval-required", "ask")).isError).toBe(false);
    expect((yield* configure("full-access", "yolo")).isError).toBe(false);
    expect(picks).toHaveLength(2);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(agentThreadId, {
              runtimeMode: "approval-required",
              interactionMode: "default",
              activeRunId: null,
            }),
            projectId: ProjectId.make("project"),
            providerInstanceId: ProviderInstanceId.make("acp-agent"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("acp-agent"),
              model: "default",
              options: [{ id: "_t3/session-mode", value: "ask" }],
            },
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            "modelSelection" in command
              ? Effect.sync(() => {
                  picks.push(command.modelSelection);
                  return { sequence: 7, storedEvents: [] };
                })
              : real.dispatch(command),
        }),
      }),
    ),
  );
});

it.effect("hides act-as-caller tools from a client caller", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const error = yield* server
      .callTool({
        name: "delegate_task",
        arguments: { task: "Review", mode: "async" },
      })
      .pipe(
        Effect.flip,
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(error.message).toContain("Tool 'delegate_task' not found");
  }).pipe(Effect.provide(layerOrchestratorServer())),
);

function scheduledTask(id: string, runtimeMode: "auto" | "full-access"): ScheduledTask {
  return {
    id: ScheduledTaskId.make(id),
    title: id,
    prompt: "Check the build",
    enabled: true,
    projectId: ProjectId.make("project-a"),
    threadId: null,
    sendMode: "queue",
    schedule: { type: "interval", everyMs: 3_600_000 },
    workspaceStrategy: {
      type: "worktree",
      baseRef: GitRefName.make("main"),
      startFromOrigin: true,
    },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    nextRunAt: null,
    lastRunStatus: "never",
    lastRunAt: null,
    lastRunError: null,
    runCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

it.effect("a caller cannot rewrite a scheduled task that runs above its own modes", () => {
  const upserts: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const update = yield* call("schedule_task", {
      scheduledTaskId: "task-full-access",
      prompt: "Run something else",
    });
    expect(declaredFailure(update)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const remove = yield* call("delete_scheduled_task", { scheduledTaskId: "task-full-access" });
    expect(declaredFailure(remove)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const allowed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      enabled: false,
    });
    expect(allowed.isError).toBe(false);
    const fresh = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      freshSession: true,
    });
    expect(fresh.structuredContent).toMatchObject({ freshSession: true });
    const steering = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      sendMode: "auto",
    });
    // Stored for when the task binds a thread; a new thread per run has no turn to steer.
    expect(upserts.at(-1)).toMatchObject({ sendMode: "auto" });
    expect(steering.structuredContent).toMatchObject({ sendMode: "queue" });
    const routed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      modelRoute: { role: "worker", class: "cheap" },
    });
    expect(routed.isError).toBe(false);
    expect(routed.structuredContent).toMatchObject({
      modelRoute: { role: "worker", class: "cheap" },
    });
    const clearedRoute = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      modelRoute: null,
    });
    expect(clearedRoute.isError).toBe(false);
    expect(clearedRoute.structuredContent).toMatchObject({ modelRoute: null });
    const badRoute = yield* Effect.flip(
      call("schedule_task", {
        scheduledTaskId: "task-auto",
        modelRoute: { role: "  " },
      }),
    );
    expect(badRoute).toBeInstanceOf(McpSchema.InvalidParams);
    const incomplete = yield* call("schedule_task", { prompt: "Run nightly" });
    expect(declaredFailure(incomplete)).toMatchObject({ code: "invalid_request" });

    const validFilters = [
      { path: "headers.x-event", op: "equals", value: "push" },
      { path: "body.action", op: "notEquals", value: "closed" },
      { path: "body.ref", op: "startsWith", value: "refs/heads/" },
      { path: "body.action", op: "in", value: ["opened", "synchronize"] },
      { path: "body.pull_request", op: "exists" },
    ];
    const filtered = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      schedule: { type: "webhook", filters: validFilters },
    });
    expect(filtered.isError).toBe(false);
    expect(filtered.structuredContent).toMatchObject({
      schedule: { type: "webhook", filters: validFilters },
    });

    for (const invalidFilter of [
      { path: "body.action", op: "in", value: "opened" },
      { path: "body.action", op: "equals", value: ["opened"] },
      { path: "body.action", op: "unknown", value: "opened" },
    ]) {
      const rejected = yield* Effect.flip(
        call("schedule_task", {
          scheduledTaskId: "task-auto",
          schedule: { type: "webhook", filters: [invalidFilter] },
        }),
      );
      expect(rejected).toBeInstanceOf(McpSchema.InvalidParams);
    }
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        wrapScheduledTasks: () => ({
          list: () =>
            Effect.succeed({
              tasks: [
                scheduledTask("task-full-access", "full-access"),
                scheduledTask("task-auto", "auto"),
              ],
            }),
          upsert: (input) =>
            Effect.sync(() => {
              upserts.push(input);
              const base = scheduledTask(input.id ?? "task-auto", "auto");
              return {
                task: {
                  ...base,
                  ...(input.title === undefined ? {} : { title: input.title }),
                  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                  ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
                  ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                  ...(input.threadMode === undefined ? {} : { threadMode: input.threadMode }),
                  ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
                  ...(input.workspaceStrategy === undefined
                    ? {}
                    : { workspaceStrategy: input.workspaceStrategy }),
                  ...(input.modelSelection === undefined
                    ? {}
                    : { modelSelection: input.modelSelection }),
                  ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
                  ...(input.interactionMode === undefined
                    ? {}
                    : { interactionMode: input.interactionMode }),
                  ...(input.modelRoute === undefined ? {} : { modelRoute: input.modelRoute }),
                  schedule:
                    input.schedule.type === "webhook"
                      ? { ...input.schedule, signature: null }
                      : input.schedule,
                },
              };
            }),
        }),
      }),
    ),
  );
});

it.effect.each([
  { toolName: "t3_thread_interrupt", args: {} },
  { toolName: "t3_thread_force_stop", args: { runId: "run:active" } },
  { toolName: "t3_workflow_stop", args: { subagentId: "workflow-coordinator" } },
])(
  "a caller cannot use $toolName on a thread that runs above its own modes",
  ({ toolName, args }) => {
    const targetThreadId = ThreadId.make("full-access-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: toolName,
          arguments: {
            threadId: targetThreadId,
            ...args,
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(result)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(targetThreadId, {
                runtimeMode: "full-access",
                interactionMode: "default",
                activeRunId: null,
              }),
              projectId: ProjectId.make("project-a"),
            },
          ],
          wrapThreads: () => ({
            stopWorkflow: () => Effect.die("workflow stop must not dispatch above the ceiling"),
            interruptThread: () => Effect.die("interrupt must not dispatch above the ceiling"),
            forceStopThread: () => Effect.die("force stop must not dispatch above the ceiling"),
          }),
        }),
      ),
    );
  },
);

it.effect(
  "t3_background_wait marks work from a turn Claude started before T3 started its run and reports unmatched tasks as task_not_found",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const callWait = (taskIds: ReadonlyArray<string>) =>
        server.callTool({ name: "t3_background_wait", arguments: { taskIds } }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            capabilities: new Set<McpInvocationContext.McpCapability>([
              "orchestration",
              "background-wait",
            ]),
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const result = yield* callWait(["checks"]);
      expect(result.structuredContent).toEqual({ matched: ["checks"], unmatched: [] });
      const analytics: { code?: string } = {};
      const missing = yield* callWait(["missing"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      expect(declaredFailure(missing)).toMatchObject({ code: "task_not_found" });
      expect(analytics.code).toBe("task_not_found");
      const finished = yield* callWait(["finished"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      // The agent reads the same failure either way; only analytics tells the two apart.
      expect(declaredFailure(finished)).toEqual(declaredFailure(missing));
      expect(analytics.code).toBe("task_not_found_finished");
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
          wrapThreads: () => ({
            awaitBackgroundTasks: ({ threadId, taskIds }) =>
              taskIds.includes("checks")
                ? Effect.succeed({ matched: taskIds, unmatched: [] })
                : Effect.fail(
                    new ThreadManagement.ThreadManagementBackgroundWaitError({
                      threadId,
                      reason: "unmatched",
                      ...(taskIds.includes("finished")
                        ? { unmatchedKind: "finished" as const }
                        : {}),
                    }),
                  ),
          }),
        }),
      ),
    ),
);

it.effect("discovers workflow stop targets and requires orchestration capability", () => {
  const workflowThreadId = ThreadId.make("workflow-parent");
  const shell = McpToolAccessTestkit.liveThreadShell(workflowThreadId);
  const subagentId = NodeId.make("workflow-coordinator");
  const itemId = TurnItemId.make("workflow-coordinator-activity");
  const row: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: workflowThreadId,
    sourceItemId: itemId,
    item: {
      id: itemId,
      threadId: workflowThreadId,
      runId: shell.activeRunId,
      nodeId: subagentId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "running",
      title: "Workflow: checkout review",
      startedAt: shell.createdAt,
      completedAt: null,
      updatedAt: shell.updatedAt,
      type: "subagent",
      subagentId,
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: ThreadId.make("workflow-child"),
      prompt: "Review checkout",
      result: null,
    },
  };
  const stopped: Array<{ readonly threadId: ThreadId; readonly subagentId: string }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const callerScope = clientScope("full-access");
    const readPage = (args: Record<string, unknown>) =>
      server
        .callTool({
          name: "t3_thread_read",
          arguments: { threadId: workflowThreadId, view: "activity", ...args },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const read = yield* readPage({});
    expect(read.isError).toBe(false);
    const result = yield* decodeThreadReadResult(read.structuredContent);
    expect(result.thread.handoffTokenCap).toBe(3000);
    expect(result.items[0]?.subagentId).toBe(subagentId);
    expect(result.items.map((item) => item.position)).toEqual([5, 6, 7, 8, 9]);
    const previous = yield* readPage({ beforePosition: result.earlierPosition });
    const full = yield* readPage({ detail: "full" });
    const fullResult = yield* decodeThreadReadResult(full.structuredContent);
    const previousResult = yield* decodeThreadReadResult(previous.structuredContent);
    expect([...previousResult.items, ...result.items]).toEqual(fullResult.items);
    const call = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name: "t3_workflow_stop",
          arguments: { threadId: workflowThreadId, subagentId: result.items[0]?.subagentId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const denied = yield* call({ ...callerScope, capabilities: new Set(["worktree"]) });
    expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
    expect(stopped).toEqual([]);
    const allowed = yield* call(callerScope);
    expect(allowed.isError).toBe(false);
    expect(stopped).toEqual([{ threadId: "workflow-parent", subagentId: "workflow-coordinator" }]);
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        seedThreads: [shell],
        wrapThreads: (real) => ({
          getProjectThreadRecords: (...args) =>
            real.getProjectThreadRecords(...args).pipe(
              Effect.map((records) => ({
                ...records,
                thread: { ...records.thread, handoffTokenCap: 3000 },
              })),
            ),
          getRunCount: () => Effect.succeed(1),
          getTimelinePage: (_threadId, { limit, beforePosition }) => {
            const end = Math.min(10, beforePosition ?? 10);
            const start = Math.max(0, end - limit);
            return Effect.succeed({
              items: Array.from({ length: end - start }, (_, index) => {
                const position = start + index;
                const id = TurnItemId.make(`workflow-activity-${position}`);
                return { ...row, position, sourceItemId: id, item: { ...row.item, id } };
              }),
              totalItems: 10,
              hasMore: end < 10,
              hasEarlier: start > 0,
            });
          },
          stopWorkflow: (input) =>
            Effect.sync(() => {
              stopped.push(input);
            }),
        }),
      }),
    ),
  );
});

it.effect("only the caller that prepared a pending upload can discard it", () => {
  const otherThreadId = ThreadId.make("other-thread");
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const prepared = yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    const otherThread = {
      ...scope,
      requestNamespace: "other-session",
      thread: { ...scope.thread!, threadId: otherThreadId },
    };

    const refused = yield* call("t3_attachment_discard", { attachmentId }, otherThread);
    expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });

    yield* TestClock.adjust(24 * 60 * 60 * 1000 + 5 * 60_000);
    yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "later.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );

    const discarded = yield* call(
      "t3_attachment_discard",
      { attachmentId },
      { ...scope, requestNamespace: "mcp-core-session-2" },
    );
    expect(discarded.isError).toBe(false);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-attachment-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-1"),
              }),
              McpToolAccessTestkit.liveThreadShell(otherThreadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-2"),
              }),
            ],
          }),
        ),
      ),
    ),
  );
});

const sendTargetId = ThreadId.make("send-target-thread");
const sendCommand = {
  commandId: CommandId.make("mcp-core-send"),
  commandType: "message.dispatch",
};

it.effect.each([
  {
    outcome: "says that the missing workspace could not be recreated",
    refusal: new ThreadManagement.ThreadManagementWorktreeRestoreError({
      threadId: sendTargetId,
      cause: new Error("The branch no longer exists."),
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "thread_not_sendable",
      message:
        "Couldn't recreate the missing workspace of thread send-target-thread, so the message was not sent. The branch no longer exists.",
    },
  },
  {
    outcome: "passes on the text reason of an orchestrator rejection",
    refusal: new OrchestratorCommandRejectedError({
      ...sendCommand,
      cause: "Thread send-target-thread is deleted.",
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "Thread send-target-thread is deleted.",
    },
  },
  {
    outcome: "keeps an internal dispatch cause private",
    refusal: new OrchestratorDispatchError({
      ...sendCommand,
      cause: new Error("private-storage-path"),
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "The operation could not be completed.",
    },
  },
])("t3_thread_send_attachments $outcome", ({ refusal, reply }) => {
  const stored = ChatImageAttachment.make({
    type: "image",
    id: "owned-image",
    name: "original.png",
    mimeType: "image/png",
    sizeBytes: 12,
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "t3_thread_send_attachments",
        arguments: { threadId: sendTargetId, message: "See the file.", attachments: [stored] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toEqual(reply);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-attachment-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId),
              McpToolAccessTestkit.liveThreadShell(sendTargetId),
            ],
            wrapThreads: (real) => ({
              getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
              getProjectThreadRecords: (...args) =>
                real.getProjectThreadRecords(...args).pipe(
                  Effect.map((records) => ({
                    ...records,
                    messages: [
                      {
                        id: MessageId.make("send-target-message"),
                        threadId: sendTargetId,
                        createdBy: "user" as const,
                        creationSource: "web" as const,
                        runId: null,
                        nodeId: null,
                        role: "user" as const,
                        text: "",
                        attachments: [stored],
                        streaming: false,
                        createdAt: records.thread.createdAt,
                        updatedAt: records.thread.updatedAt,
                      },
                    ],
                  })),
                ),
              sendToThread: () => Effect.fail(refusal),
            }),
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "t3_thread_list settled:false with an empty statuses list lists the unsettled threads",
  () => {
    const unsettled = McpToolAccessTestkit.liveThreadShell(ThreadId.make("unsettled-thread"));
    const settled = {
      ...McpToolAccessTestkit.liveThreadShell(ThreadId.make("settled-thread")),
      settledOverride: "settled",
    } as const;
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const list = (args: Record<string, unknown>, caller = client) =>
        server
          .callTool({
            name: "t3_thread_list",
            arguments: { projectId: unsettled.projectId, settled: false, statuses: [], ...args },
          })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              clientScope("full-access"),
            ),
            Effect.provideService(McpSchema.McpServerClient, caller),
          );
      const result = yield* list({});
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        threads: [{ threadId: unsettled.id, settled: false }],
        total: 1,
      });
      expect(result.structuredContent).not.toHaveProperty("threads.0.providerInstanceId");
      const full = yield* list({ detail: "full" });
      expect(full.structuredContent).toMatchObject({
        threads: [
          { threadId: unsettled.id, providerInstanceId: unsettled.modelSelection.instanceId },
        ],
        total: 1,
      });
      const legacyCli = yield* list(
        {},
        McpSchema.McpServerClient.of({
          ...client,
          clientInfo: { name: "t3-thread-cli", version: "0.0.0" },
        }),
      );
      const legacyPage = yield* decodeLegacyThreadList(legacyCli.structuredContent);
      expect(legacyPage).toEqual(full.structuredContent);
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          prefix: "t3-mcp-thread-list-",
          seedProjectId: unsettled.projectId,
          wrapThreads: () => ({
            listProjectThreads: () => Effect.succeed([unsettled, settled]),
            getShellSnapshot: () => Effect.succeed({ threads: [unsettled, settled] } as never),
          }),
        }),
      ),
    );
  },
);

it.effect("replays an attachment send after the client loses the reply", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation = clientScope("full-access"),
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const upload = { type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 4 };
    const prepared = yield* call("t3_attachment_prepare_upload", { upload });
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    yield* fs.writeFile(path.join(config.attachmentsDir, `${attachmentId}.png`), new Uint8Array(4));
    const input = {
      threadId,
      clientRequestId: "lost-reply",
      message: "Check this",
      attachments: [{ ...upload, id: attachmentId }],
    };
    const send = (args: Record<string, unknown>, caller = clientScope("full-access")) =>
      call("t3_thread_send_attachments", args, caller);
    const [original, concurrent] = yield* Effect.all([send(input), send(input)], {
      concurrency: 2,
    });
    expect(original.isError).toBe(false);
    expect(concurrent.structuredContent).toEqual(original.structuredContent);
    expect((yield* call("t3_attachment_discard", { attachmentId })).isError).toBe(false);

    const retry = yield* send(input);
    expect(retry.structuredContent).toEqual(original.structuredContent);
    expect(declaredFailure(yield* send(input, clientScope("approval-required")))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(declaredFailure(yield* send({ ...input, message: "Different" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(
      declaredFailure(
        yield* send({
          ...input,
          attachments: [{ ...upload, id: attachmentId, name: "other.png" }],
        }),
      ),
    ).toMatchObject({ code: "invalid_request" });
    const records = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
    expect(records.messages).toHaveLength(1);
    expect(records.runs).toHaveLength(1);
    expect(retry.structuredContent).toMatchObject({
      threadId,
      messageId: records.messages[0]!.id,
      runId: records.runs[0]!.id,
    });
    expect(yield* fs.readDirectory(config.attachmentsDir)).toHaveLength(1);

    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* worker.drain();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.turn).toMatchObject({
      runId: records.runs[0]!.id,
      message: {
        messageId: records.messages[0]!.id,
        attachments: records.messages[0]!.attachments,
      },
    });

    const fresh = {
      threadId,
      message: input.message,
      attachments: records.messages[0]!.attachments,
    };
    const other = clientScope("full-access", "other");
    expect((yield* send({ ...fresh, clientRequestId: input.clientRequestId }, other)).isError).toBe(
      false,
    );
    expect((yield* send({ ...fresh, clientRequestId: "next" })).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    const after = yield* threads.getThreadRecords(threadId, ["messages"]);
    expect(after.messages.filter((message) => message.createdBy === "agent")).toHaveLength(5);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provideMerge(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
            adapterRegistry: ProviderAdapterRegistry.layerSingle(
              McpToolkitSupport.makeScriptedProviderAdapter({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5",
                cwd: process.cwd(),
                capabilities: CodexProviderCapabilities,
                turns,
              }),
            ),
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "t3_thread_send_attachments mode:queue starts when idle and queues a new turn while running",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const steers: Array<string> = [];
    const baseAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      model: "gpt-5",
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns,
    });
    const adapter = {
      ...baseAdapter,
      openSession: (input: Parameters<typeof baseAdapter.openSession>[0]) =>
        baseAdapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            steerTurn: (steerInput: Parameters<typeof session.steerTurn>[0]) =>
              Effect.sync(() => {
                steers.push(steerInput.message.text);
              }),
          })),
        ),
    };
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const call = (
        name: string,
        args: Record<string, unknown>,
        invocation = clientScope("full-access"),
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const stageUpload = (name: string) =>
        Effect.gen(function* () {
          const upload = { type: "image", name, mimeType: "image/png", sizeBytes: 4 };
          const prepared = yield* call("t3_attachment_prepare_upload", { upload });
          const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
          yield* fs.writeFile(
            path.join(config.attachmentsDir, `${attachmentId}.png`),
            new Uint8Array(4),
          );
          return { ...upload, id: attachmentId };
        });

      const firstFile = yield* stageUpload("idle.png");
      const idleSend = yield* call("t3_thread_send_attachments", {
        threadId,
        mode: "queue",
        message: "Start when idle",
        attachments: [firstFile],
      });
      expect(idleSend.isError).toBe(false);
      yield* worker.drain();
      expect(turns).toHaveLength(1);
      const activeRunId = (idleSend.structuredContent as { readonly runId: RunId }).runId;

      const queuedFile = yield* stageUpload("queued.png");
      const queuedSend = yield* call("t3_thread_send_attachments", {
        threadId,
        mode: "queue",
        message: "Queue behind running turn",
        attachments: [queuedFile],
      });
      expect(queuedSend.isError).toBe(false);
      const queuedReceipt = queuedSend.structuredContent as {
        readonly runId: RunId;
        readonly status: string;
      };
      expect(queuedReceipt.runId).not.toBe(activeRunId);
      expect(queuedReceipt.status).toBe("queued");
      yield* worker.drain();
      expect(steers).toEqual([]);
      expect(turns).toHaveLength(1);

      const autoFile = yield* stageUpload("auto.png");
      const autoSend = yield* call("t3_thread_send_attachments", {
        threadId,
        mode: "auto",
        message: "Steer under auto",
        attachments: [autoFile],
      });
      expect(autoSend.isError).toBe(false);
      expect(autoSend.structuredContent).toMatchObject({ runId: activeRunId, status: "running" });
      yield* worker.drain();
      expect(steers).toHaveLength(1);
      expect(steers[0]).toContain("Steer under auto");

      const invalidMode = yield* call("t3_thread_send_attachments", {
        threadId,
        mode: "steer",
        message: "Unsupported mode",
        attachments: [queuedFile],
      }).pipe(Effect.flip);
      expect(invalidMode).toMatchObject({ _tag: "InvalidParams", code: -32602 });

      const runs = (yield* threads.getThreadRecords(threadId, ["runs"])).runs;
      expect(runs.map((run) => ({ id: run.id, status: run.status }))).toEqual([
        { id: activeRunId, status: "running" },
        { id: queuedReceipt.runId, status: "queued" },
      ]);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerAttachmentToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(AssetSigner.layer),
          Layer.provideMerge(
            layerCoreSupport({
              seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "t3_thread_send_attachments logicalRequestId dedupes across sessions, concurrent calls, and claimed uploads",
  () => {
    const targetId = ThreadId.make("mcp-core-attachment-target");
    const otherTargetId = ThreadId.make("mcp-core-attachment-other-target");
    const otherCallerId = ThreadId.make("mcp-core-attachment-other-caller");
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const crypto = yield* Digest.Digest;
      const call = (
        name: string,
        args: Record<string, unknown>,
        invocation: McpInvocationContext.McpInvocationScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const sessionScope = (session: string, callerId = threadId) => ({
        ...scope,
        requestNamespace: session,
        thread: { ...scope.thread!, threadId: callerId, providerSessionId: session },
      });
      const session1 = sessionScope("session-a");
      const session2 = sessionScope("session-b");
      const session3 = sessionScope("session-c");

      const upload = { type: "image", name: "screen.png", mimeType: "image/png", sizeBytes: 4 };
      const prepared = yield* call("t3_attachment_prepare_upload", { upload }, session1);
      const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
      yield* fs.writeFile(
        path.join(config.attachmentsDir, `${attachmentId}.png`),
        new Uint8Array(4),
      );
      const baseArgs = {
        threadId: targetId,
        logicalRequestId: "send-attachments-once",
        mode: "queue" as const,
        message: "Review this screenshot",
        attachments: [{ ...upload, id: attachmentId }],
      };

      const [first, concurrent] = yield* Effect.all(
        [
          call(
            "t3_thread_send_attachments",
            { ...baseArgs, clientRequestId: "transport-1" },
            session1,
          ),
          call(
            "t3_thread_send_attachments",
            { ...baseArgs, clientRequestId: "transport-2" },
            session2,
          ),
        ],
        { concurrency: 2 },
      );
      expect(first.isError).toBe(false);
      expect(concurrent.structuredContent).toEqual(first.structuredContent);

      // Remove the pending upload after the first send claimed it; retry must still succeed.
      expect((yield* call("t3_attachment_discard", { attachmentId }, session1)).isError).toBe(
        false,
      );
      const afterClaim = yield* call("t3_thread_send_attachments", baseArgs, session3);
      expect(afterClaim.isError).toBe(false);
      expect(afterClaim.structuredContent).toEqual(first.structuredContent);

      // Access and mode-limit checks still run on retries.
      expect(
        declaredFailure(
          yield* call("t3_thread_send_attachments", baseArgs, clientScope("approval-required")),
        ),
      ).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(
        declaredFailure(
          yield* call("t3_thread_send_attachments", baseArgs, {
            environmentId,
            requestNamespace: "client:linked-peer",
            thread: undefined,
            client: {
              sessionId: "linked-peer",
              label: "Linked",
              access: "auto",
              linked: true,
            },
            issuedAt: 0,
            capabilities: new Set(["orchestration"]),
          }),
        ),
      ).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(
        declaredFailure(
          yield* call(
            "t3_thread_send_attachments",
            { ...baseArgs, threadId: otherTargetId },
            {
              environmentId,
              requestNamespace: "client:linked-peer",
              thread: undefined,
              client: {
                sessionId: "linked-peer",
                label: "Linked",
                access: "auto",
                linked: true,
              },
              issuedAt: 0,
              capabilities: new Set(["orchestration"]),
            },
          ),
        ),
      ).toMatchObject({ code: "capability_denied" });

      // Same logicalRequestId with different text, files, thread, or mode is refused.
      for (const mutated of [
        { ...baseArgs, message: "Different text" },
        { ...baseArgs, attachments: [{ ...upload, id: attachmentId, name: "other.png" }] },
        { ...baseArgs, threadId: otherTargetId },
        { ...baseArgs, mode: "auto" as const },
      ]) {
        const refused = yield* call("t3_thread_send_attachments", mutated, session3);
        expect(declaredFailure(refused)).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("logicalRequestId"),
        });
      }

      // Another caller using the same logicalRequestId is isolated.
      const otherUpload = yield* call("t3_attachment_prepare_upload", { upload }, session1);
      const otherAttachmentId = (otherUpload.structuredContent as { readonly attachmentId: string })
        .attachmentId;
      yield* fs.writeFile(
        path.join(config.attachmentsDir, `${otherAttachmentId}.png`),
        new Uint8Array(4),
      );
      const otherCallerSend = yield* call(
        "t3_thread_send_attachments",
        { ...baseArgs, attachments: [{ ...upload, id: otherAttachmentId }] },
        sessionScope("other-caller-session", otherCallerId),
      );
      expect(otherCallerSend.isError).toBe(false);
      expect(otherCallerSend.structuredContent).not.toEqual(first.structuredContent);

      // Legacy calls without logicalRequestId or mode keep exact command/message IDs byte for byte.
      const legacyUpload = yield* call("t3_attachment_prepare_upload", { upload }, session1);
      const legacyAttachmentId = (
        legacyUpload.structuredContent as { readonly attachmentId: string }
      ).attachmentId;
      yield* fs.writeFile(
        path.join(config.attachmentsDir, `${legacyAttachmentId}.png`),
        new Uint8Array(4),
      );
      const legacyAttachment = { ...upload, id: legacyAttachmentId };
      const legacySend = yield* call(
        "t3_thread_send_attachments",
        {
          threadId: targetId,
          clientRequestId: "legacy-key",
          message: "Legacy",
          attachments: [legacyAttachment],
        },
        session1,
      );
      expect(legacySend.isError).toBe(false);
      const expectedCommandId = stableCommandId({
        scope: session1,
        requestKey: "legacy-key",
        operation: "thread-send-attachments",
      });
      const expectedDigest = yield* crypto.digest(
        Digest.sha256,
        new TextEncoder().encode(
          stableStringify([expectedCommandId, targetId, "Legacy", [legacyAttachment]]),
        ),
      );
      expect(legacySend.structuredContent).toMatchObject({
        messageId: MessageId.make(`message:mcp:attachments:${Hex.encode(expectedDigest)}`),
      });
      expect(
        declaredFailure(
          yield* call(
            "t3_thread_send_attachments",
            {
              threadId: targetId,
              clientRequestId: "legacy-key",
              mode: "queue",
              message: "Legacy",
              attachments: [legacyAttachment],
            },
            session1,
          ),
        ),
      ).toMatchObject({ code: "invalid_request" });

      const targetRecords = yield* threads.getThreadRecords(targetId, ["messages", "runs"]);
      expect(targetRecords.messages.filter((m) => m.text === baseArgs.message)).toHaveLength(2);
      expect(targetRecords.runs).toHaveLength(3);
      expect((yield* threads.getThreadRecords(otherTargetId, ["messages"])).messages).toHaveLength(
        0,
      );
    }).pipe(
      Effect.provide(
        McpHttpServer.layerAttachmentToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(AssetSigner.layer),
          Layer.provideMerge(
            layerCoreSupport({
              seedThreads: [
                McpToolAccessTestkit.liveThreadShell(threadId, {
                  activeRunId: RunId.make("run:caller-1"),
                }),
                McpToolAccessTestkit.liveThreadShell(otherCallerId, {
                  activeRunId: RunId.make("run:caller-2"),
                }),
                McpToolAccessTestkit.liveThreadShell(targetId, { activeRunId: null }),
                McpToolAccessTestkit.liveThreadShell(otherTargetId, {
                  activeRunId: null,
                  runtimeMode: "auto",
                }),
              ],
              adapterRegistry: ProviderAdapterRegistry.layerSingle(
                McpToolkitSupport.makeScriptedProviderAdapter({
                  instanceId: ProviderInstanceId.make("codex"),
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5",
                  cwd: process.cwd(),
                  capabilities: CodexProviderCapabilities,
                  turns,
                }),
              ),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "t3_thread_send_attachments logicalRequestId reconciles lost responses and survives restarts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-attachment-restart-" });
      const dbPath = path.join(dir, "state.sqlite");
      const targetId = ThreadId.make("mcp-core-restart-target");
      const bootLayer = (seed: boolean) => {
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        return McpHttpServer.layerAttachmentToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(AssetSigner.layer),
          Layer.provideMerge(
            layerCoreSupport({
              baseDir: dir,
              databaseLayer: SqlitePersistence.layerFromPath(dbPath).pipe(
                Layer.provide(NodeServices.layer),
              ),
              adapterRegistry: ProviderAdapterRegistry.layerSingle(
                McpToolkitSupport.makeScriptedProviderAdapter({
                  instanceId: ProviderInstanceId.make("codex"),
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5",
                  cwd: process.cwd(),
                  capabilities: CodexProviderCapabilities,
                  turns,
                }),
              ),
              seedThreads: seed
                ? [
                    McpToolAccessTestkit.liveThreadShell(threadId, {
                      activeRunId: RunId.make("run:restart-caller"),
                    }),
                    McpToolAccessTestkit.liveThreadShell(targetId, { activeRunId: null }),
                  ]
                : [],
            }),
          ),
        );
      };
      const sessionScope = (session: string) => ({
        ...scope,
        requestNamespace: session,
        thread: { ...scope.thread!, providerSessionId: session },
      });
      const upload = { type: "image", name: "restart.png", mimeType: "image/png", sizeBytes: 4 };

      const { firstReceipt, attachmentId } = yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const config = yield* ServerConfig.ServerConfig;
        const sql = yield* SqlClient.SqlClient;
        const call = (name: string, args: Record<string, unknown>, session: string) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                sessionScope(session),
              ),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        const prepared = yield* call("t3_attachment_prepare_upload", { upload }, "boot-1");
        const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
        const sendArgs = {
          threadId: targetId,
          logicalRequestId: "survive-restart",
          mode: "queue" as const,
          message: "After restart",
          attachments: [{ ...upload, id: attachmentId }],
        };

        // Pre-commit failure (missing upload file) releases the reservation so retry succeeds.
        const beforeUpload = yield* call("t3_thread_send_attachments", sendArgs, "boot-1");
        expect(declaredFailure(beforeUpload)).toMatchObject({ code: "orchestration_error" });

        yield* fs.writeFile(
          path.join(config.attachmentsDir, `${attachmentId}.png`),
          new Uint8Array(4),
        );
        const first = yield* call("t3_thread_send_attachments", sendArgs, "boot-1");
        expect(first.isError).toBe(false);
        expect((yield* call("t3_attachment_discard", { attachmentId }, "boot-1")).isError).toBe(
          false,
        );

        // Simulate a lost response after orchestration committed, before saving the MCP receipt.
        yield* sql`UPDATE g3_mcp_logical_requests SET receipt = NULL`;
        return { firstReceipt: first.structuredContent, attachmentId };
      }).pipe(Effect.provide(bootLayer(true), { local: true }));

      // Simulate server restart: brand new toolkit, locks, and services over the same SQLite DB.
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const call = (name: string, args: Record<string, unknown>, session: string) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(
                McpInvocationContext.McpInvocationContext,
                sessionScope(session),
              ),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        const sendArgs = {
          threadId: targetId,
          logicalRequestId: "survive-restart",
          mode: "queue" as const,
          message: "After restart",
          attachments: [{ ...upload, id: attachmentId }],
        };

        // Reconciles the lost response without re-claiming the discarded pending upload.
        const recovered = yield* call("t3_thread_send_attachments", sendArgs, "boot-2-a");
        expect(recovered.isError).toBe(false);
        expect(recovered.structuredContent).toEqual(firstReceipt);

        // Subsequent duplicate after restart returns the cached receipt.
        const cached = yield* call("t3_thread_send_attachments", sendArgs, "boot-2-b");
        expect(cached.isError).toBe(false);
        expect(cached.structuredContent).toEqual(firstReceipt);

        // Changed content after restart is still refused.
        expect(
          declaredFailure(
            yield* call(
              "t3_thread_send_attachments",
              { ...sendArgs, message: "Mutated after restart" },
              "boot-2-b",
            ),
          ),
        ).toMatchObject({ code: "invalid_request" });

        const records = yield* threads.getThreadRecords(targetId, ["messages", "runs"]);
        expect(records.messages).toHaveLength(1);
        expect(records.runs).toHaveLength(1);
      }).pipe(Effect.provide(bootLayer(false), { local: true }));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "t3_thread_send_attachments preserves the accepted receipt status on lost-reply recovery after queued run cancellation",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      model: "gpt-5",
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns,
    });
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const callerScope = clientScope("full-access");
      const call = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const stageUpload = (name: string) =>
        Effect.gen(function* () {
          const upload = { type: "image", name, mimeType: "image/png", sizeBytes: 4 };
          const prepared = yield* call("t3_attachment_prepare_upload", { upload });
          const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
          yield* fs.writeFile(
            path.join(config.attachmentsDir, `${attachmentId}.png`),
            new Uint8Array(4),
          );
          return { ...upload, id: attachmentId };
        });

      // Start an active turn so the queued attachment stays queued until cancelled.
      const firstFile = yield* stageUpload("active.png");
      const started = yield* call("t3_thread_send_attachments", {
        threadId,
        mode: "queue",
        message: "Active turn",
        attachments: [firstFile],
      });
      expect(started.isError).toBe(false);
      yield* worker.drain();
      expect(turns).toHaveLength(1);

      const queuedFile = yield* stageUpload("cancel.png");
      const attachArgs = {
        threadId,
        mode: "queue" as const,
        logicalRequestId: "lost-then-cancelled-attach",
        message: "Queued attachment",
        attachments: [queuedFile],
      };
      const attachSend = yield* call("t3_thread_send_attachments", attachArgs);
      expect(attachSend.isError).toBe(false);
      const attachFirst = attachSend.structuredContent as {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
        readonly runId: RunId;
        readonly status: string;
      };
      expect(attachFirst.status).toBe("queued");

      // Simulate a lost reply before saving the MCP receipt, then cancel the queued run.
      yield* sql`UPDATE g3_mcp_logical_requests SET receipt = NULL`;
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel-queued-attach"),
        threadId,
        runId: attachFirst.runId,
      });

      const attachRetry = yield* call("t3_thread_send_attachments", attachArgs);
      expect(attachRetry.isError).toBe(false);
      expect(attachRetry.structuredContent).toEqual(attachFirst);

      // The persisted logical receipt must also retain the original queued status.
      const saved = yield* sql<{ readonly receipt: string | null }>`
        SELECT receipt FROM g3_mcp_logical_requests
      `;
      expect(JSON.parse(saved[0]!.receipt!)).toEqual(attachFirst);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerAttachmentToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(AssetSigner.layer),
          Layer.provideMerge(
            layerCoreSupport({
              seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "t3_thread_send_attachments replays saved and lost-reply receipts after target archiving while refusing new sends",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const call = (
        name: string,
        args: Record<string, unknown>,
        invocation = clientScope("full-access"),
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const stageUpload = (name: string) =>
        Effect.gen(function* () {
          const upload = { type: "image", name, mimeType: "image/png", sizeBytes: 4 };
          const prepared = yield* call("t3_attachment_prepare_upload", { upload });
          const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
          yield* fs.writeFile(
            path.join(config.attachmentsDir, `${attachmentId}.png`),
            new Uint8Array(4),
          );
          return { ...upload, id: attachmentId };
        });

      const file1 = yield* stageUpload("archived-1.png");
      const firstArgs = {
        threadId,
        logicalRequestId: "replay-after-archive",
        mode: "queue" as const,
        message: "Before archive",
        attachments: [file1],
      };
      const first = yield* call("t3_thread_send_attachments", firstArgs);
      expect(first.isError).toBe(false);

      // Archive the target thread via the real orchestration command.
      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-attachment-target"),
        threadId,
      });

      // Authorized retry with saved receipt succeeds.
      const savedReplay = yield* call("t3_thread_send_attachments", firstArgs);
      expect(savedReplay.isError).toBe(false);
      expect(savedReplay.structuredContent).toEqual(first.structuredContent);

      // Access/mode checks still run before replay on an archived target.
      expect(
        declaredFailure(
          yield* call("t3_thread_send_attachments", firstArgs, clientScope("approval-required")),
        ),
      ).toMatchObject({ code: "runtime_mode_escalation_denied" });

      // Lost-reply recovery (receipt cleared) also replays the accepted send after archiving.
      yield* sql`UPDATE g3_mcp_logical_requests SET receipt = NULL`;
      const lostReplay = yield* call("t3_thread_send_attachments", firstArgs);
      expect(lostReplay.isError).toBe(false);
      expect(lostReplay.structuredContent).toEqual(first.structuredContent);

      // A NEW send to the archived thread is still refused with today's exact message.
      const file2 = yield* stageUpload("archived-2.png");
      for (const newArgs of [
        { threadId, message: "New unkeyed", attachments: [file2] },
        {
          threadId,
          logicalRequestId: "new-on-archived",
          message: "New logical",
          attachments: [file2],
        },
      ]) {
        expect(declaredFailure(yield* call("t3_thread_send_attachments", newArgs))).toMatchObject({
          code: "invalid_request",
          message: "Unarchive the target thread before sending attachments.",
        });
      }
      expect((yield* threads.getThreadRecords(threadId, ["messages"])).messages).toHaveLength(1);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerAttachmentToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(AssetSigner.layer),
          Layer.provideMerge(
            layerCoreSupport({
              seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
              adapterRegistry: ProviderAdapterRegistry.layerSingle(
                McpToolkitSupport.makeScriptedProviderAdapter({
                  instanceId: ProviderInstanceId.make("codex"),
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5",
                  cwd: process.cwd(),
                  capabilities: CodexProviderCapabilities,
                  turns,
                }),
              ),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "t3_thread_send_attachments recovers after a rejected command without false key conflicts",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    let forceRejectedDispatch = false;
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const call = (
        name: string,
        args: Record<string, unknown>,
        invocation = clientScope("full-access"),
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const stageUpload = (name: string) =>
        Effect.gen(function* () {
          const upload = { type: "image", name, mimeType: "image/png", sizeBytes: 4 };
          const prepared = yield* call("t3_attachment_prepare_upload", { upload });
          const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
          yield* fs.writeFile(
            path.join(config.attachmentsDir, `${attachmentId}.png`),
            new Uint8Array(4),
          );
          return { ...upload, id: attachmentId };
        });

      // 1. Crash-window retained logical reservation after a stored rejected command.
      const logicalFile = yield* stageUpload("rejected-logical.png");
      const logicalArgs = {
        threadId,
        logicalRequestId: "rejected-then-retried",
        mode: "queue" as const,
        message: "Retry after rejection",
        attachments: [logicalFile],
      };
      yield* sql`
        CREATE TRIGGER block_logical_delete
        BEFORE DELETE ON g3_mcp_logical_requests
        BEGIN
          SELECT RAISE(ABORT, 'simulated crash before release');
        END
      `;
      forceRejectedDispatch = true;
      const firstFailed = yield* call("t3_thread_send_attachments", logicalArgs);
      expect(firstFailed.isError).toBe(true);
      forceRejectedDispatch = false;
      yield* sql`DROP TRIGGER block_logical_delete`;

      // Verify the rejected orchestration receipt and retained logical reservation exist with no message.
      const rejectedRows = yield* sql<{ readonly status: string }>`
        SELECT status FROM orchestration_command_receipts
      `;
      expect(rejectedRows).toEqual([{ status: "rejected" }]);
      const retainedLogical = yield* sql<{ readonly receipt: string | null }>`
        SELECT receipt FROM g3_mcp_logical_requests
      `;
      expect(retainedLogical).toEqual([{ receipt: null }]);
      expect((yield* threads.getThreadRecords(threadId, ["messages"])).messages).toHaveLength(0);

      // Two concurrent retries must rotate past the rejected command and create exactly one message.
      const [retryA, retryB] = yield* Effect.all(
        [
          call("t3_thread_send_attachments", logicalArgs),
          call("t3_thread_send_attachments", logicalArgs),
        ],
        { concurrency: 2 },
      );
      expect(retryA.isError).toBe(false);
      expect(retryB.isError).toBe(false);
      expect(retryB.structuredContent).toEqual(retryA.structuredContent);
      expect((yield* threads.getThreadRecords(threadId, ["messages"])).messages).toHaveLength(1);

      // 2. Legacy clientRequestId-only retry after a stored rejection returns the real rejection reason, not false conflict.
      const clientFile = yield* stageUpload("rejected-client.png");
      const clientArgs = {
        threadId,
        clientRequestId: "rejected-client-key",
        message: "Client rejected",
        attachments: [clientFile],
      };
      forceRejectedDispatch = true;
      const clientFirst = yield* call("t3_thread_send_attachments", clientArgs);
      expect(clientFirst.isError).toBe(true);
      forceRejectedDispatch = false;
      const clientRetry = yield* call("t3_thread_send_attachments", clientArgs);
      const clientFailure = declaredFailure(clientRetry);
      expect(clientFailure).toMatchObject({ code: "orchestration_error" });
      expect(clientFailure.message).not.toContain("already used for another send");

      // 3. Real key conflict on an accepted clientRequestId still returns the conflict text.
      const conflictFile = yield* stageUpload("accepted-client.png");
      const acceptedArgs = {
        threadId,
        clientRequestId: "accepted-client-key",
        message: "Original",
        attachments: [conflictFile],
      };
      expect((yield* call("t3_thread_send_attachments", acceptedArgs)).isError).toBe(false);
      expect(
        declaredFailure(
          yield* call("t3_thread_send_attachments", { ...acceptedArgs, message: "Different" }),
        ),
      ).toMatchObject({
        code: "invalid_request",
        message:
          "This clientRequestId was already used for another send. Use a new key for a new message.",
      });
    }).pipe(
      Effect.provide(
        McpHttpServer.layerAttachmentToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(AssetSigner.layer),
          Layer.provideMerge(
            layerCoreSupport({
              seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
              adapterRegistry: ProviderAdapterRegistry.layerSingle(
                McpToolkitSupport.makeScriptedProviderAdapter({
                  instanceId: ProviderInstanceId.make("codex"),
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5",
                  cwd: process.cwd(),
                  capabilities: CodexProviderCapabilities,
                  turns,
                }),
              ),
              wrapThreads: (real) => ({
                sendToThread: (input) =>
                  forceRejectedDispatch
                    ? real
                        .dispatch({
                          type: "message.dispatch",
                          commandId: input.commandId,
                          threadId: input.threadId,
                          messageId: input.messageId,
                          text: input.text,
                          attachments: input.attachments,
                          dispatchMode: {
                            type: "steer_active",
                            targetRunId: RunId.make("run:nonexistent-target"),
                          },
                          createdBy: input.createdBy,
                          creationSource: input.creationSource,
                        })
                        .pipe(Effect.as(undefined as never))
                    : real.sendToThread(input),
              }),
            }),
          ),
        ),
      ),
    );
  },
);

/**
 * Strips testkit-only EventStoreV2/CommandReceiptStoreV2 and LogicalMcpRequests from the
 * attachment registration layer so it sees the exact services production provides at
 * server.ts:1044 + runtimeLayer.ts:466 (OrchestrationEventStore, OrchestrationCommandReceipts, SqlClient).
 */
const layerProductionAttachmentToolkit = (
  support: ReturnType<typeof layerCoreSupport>,
  overrides?: {
    readonly receiptRepo?: Layer.Layer<
      OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
      never,
      SqlClient.SqlClient
    >;
    readonly eventStore?: Layer.Layer<
      OrchestrationEventStore.OrchestrationEventStore,
      never,
      SqlClient.SqlClient
    >;
  },
) => {
  const productionInfrastructure = Layer.mergeAll(
    overrides?.receiptRepo ?? OrchestrationCommandReceipts.layer,
    overrides?.eventStore ?? OrchestrationEventStore.layer,
  );
  const productionEnv = Layer.effectContext(
    Layer.build(support).pipe(
      Effect.map((ctx) => {
        const next = new Map(ctx.mapUnsafe);
        next.delete(EventStore.EventStoreV2.key);
        next.delete(CommandReceiptStore.CommandReceiptStoreV2.key);
        next.delete("t3/mcp/LogicalMcpRequests");
        return Context.makeUnsafe(next) as typeof ctx;
      }),
    ),
  );
  return McpHttpServer.layerAttachmentToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(AssetSigner.layer),
    Layer.provide(productionInfrastructure),
    Layer.provideMerge(productionEnv),
  );
};

it.effect(
  "t3_thread_send_attachments preserves queued receipt under production services without EventStoreV2",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const steers: Array<string> = [];
    const baseAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      model: "gpt-5",
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns,
    });
    const adapter = {
      ...baseAdapter,
      openSession: (input: Parameters<typeof baseAdapter.openSession>[0]) =>
        baseAdapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            steerTurn: (steerInput: Parameters<typeof session.steerTurn>[0]) =>
              Effect.sync(() => {
                steers.push(steerInput.message.text);
              }),
          })),
        ),
    };
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const callerScope = clientScope("full-access");
      const call = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const stageUpload = (name: string) =>
        Effect.gen(function* () {
          const upload = { type: "image", name, mimeType: "image/png", sizeBytes: 4 };
          const prepared = yield* call("t3_attachment_prepare_upload", { upload });
          const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
          yield* fs.writeFile(
            path.join(config.attachmentsDir, `${attachmentId}.png`),
            new Uint8Array(4),
          );
          return { ...upload, id: attachmentId };
        });

      const activeFile = yield* stageUpload("prod-active.png");
      const started = yield* call("t3_thread_send_attachments", {
        threadId,
        mode: "queue",
        message: "Active turn",
        attachments: [activeFile],
      });
      expect(started.isError).toBe(false);
      yield* worker.drain();
      expect(turns).toHaveLength(1);
      const activeRunId = (started.structuredContent as { readonly runId: RunId }).runId;

      // 1. Queued attachment cancelled after lost reply replays as original `queued`.
      const queuedFile = yield* stageUpload("prod-cancel.png");
      const queuedArgs = {
        threadId,
        mode: "queue" as const,
        logicalRequestId: "prod-lost-then-cancelled",
        message: "Queued under prod services",
        attachments: [queuedFile],
      };
      const queuedFirst = (yield* call("t3_thread_send_attachments", queuedArgs))
        .structuredContent as {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
        readonly runId: RunId;
        readonly status: string;
      };
      expect(queuedFirst.status).toBe("queued");

      // 2. Auto steer also replays its original running receipt after lost reply.
      const steerFile = yield* stageUpload("prod-steer.png");
      const steerArgs = {
        threadId,
        mode: "auto" as const,
        logicalRequestId: "prod-lost-steer",
        message: "Steered under prod services",
        attachments: [steerFile],
      };
      const steerFirst = (yield* call("t3_thread_send_attachments", steerArgs))
        .structuredContent as {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
        readonly runId: RunId;
        readonly status: string;
      };
      expect(steerFirst).toMatchObject({ runId: activeRunId, status: "running" });

      yield* sql`UPDATE g3_mcp_logical_requests SET receipt = NULL`;
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("prod-cancel-queued"),
        threadId,
        runId: queuedFirst.runId,
      });

      const queuedRetry = yield* call("t3_thread_send_attachments", queuedArgs);
      expect(queuedRetry.isError).toBe(false);
      expect(queuedRetry.structuredContent).toEqual(queuedFirst);

      const steerRetry = yield* call("t3_thread_send_attachments", steerArgs);
      expect(steerRetry.isError).toBe(false);
      expect(steerRetry.structuredContent).toEqual(steerFirst);
    }).pipe(
      Effect.provide(
        layerProductionAttachmentToolkit(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
            adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          }),
        ),
      ),
    );
  },
);

it.effect(
  "t3_thread_send_attachments preserves original queued runId and status after promote-to-steer",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const steers: Array<string> = [];
    const baseAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      model: "gpt-5",
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns,
    });
    const adapter = {
      ...baseAdapter,
      openSession: (input: Parameters<typeof baseAdapter.openSession>[0]) =>
        baseAdapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            steerTurn: (steerInput: Parameters<typeof session.steerTurn>[0]) =>
              Effect.sync(() => {
                steers.push(steerInput.message.text);
              }),
          })),
        ),
    };
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const callerScope = clientScope("full-access");
      const call = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const stageUpload = (name: string) =>
        Effect.gen(function* () {
          const upload = { type: "image", name, mimeType: "image/png", sizeBytes: 4 };
          const prepared = yield* call("t3_attachment_prepare_upload", { upload });
          const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
          yield* fs.writeFile(
            path.join(config.attachmentsDir, `${attachmentId}.png`),
            new Uint8Array(4),
          );
          return { ...upload, id: attachmentId };
        });

      const activeFile = yield* stageUpload("promote-active.png");
      const started = yield* call("t3_thread_send_attachments", {
        threadId,
        mode: "queue",
        message: "Active turn",
        attachments: [activeFile],
      });
      expect(started.isError).toBe(false);
      yield* worker.drain();
      const activeRunId = (started.structuredContent as { readonly runId: RunId }).runId;

      const queuedFile = yield* stageUpload("promote-queued.png");
      const queuedArgs = {
        threadId,
        mode: "queue" as const,
        logicalRequestId: "lost-then-promoted",
        message: "Promoted later",
        attachments: [queuedFile],
      };
      const queuedSend = yield* call("t3_thread_send_attachments", queuedArgs);
      expect(queuedSend.isError).toBe(false);
      const queuedFirst = queuedSend.structuredContent as {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
        readonly runId: RunId;
        readonly status: string;
      };
      expect(queuedFirst.runId).not.toBe(activeRunId);
      expect(queuedFirst.status).toBe("queued");

      // Clear saved logical receipt and promote the queued message into the active run.
      yield* sql`UPDATE g3_mcp_logical_requests SET receipt = NULL`;
      yield* threads.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote-queued-attachment"),
        threadId,
        queuedRunId: queuedFirst.runId,
        targetRunId: activeRunId,
        unattended: true,
      });

      // Confirm live projection moved the message to the active run.
      const projected = yield* threads.getThreadRecords(threadId, ["messages"], {
        messageIds: [queuedFirst.messageId],
      });
      expect(projected.messages[0]?.runId).toBe(activeRunId);

      // Retry must still return the original queued runId and `queued` status.
      const retry = yield* call("t3_thread_send_attachments", queuedArgs);
      expect(retry.isError).toBe(false);
      expect(retry.structuredContent).toEqual(queuedFirst);
      const saved = yield* sql<{ readonly receipt: string | null }>`
        SELECT receipt FROM g3_mcp_logical_requests
      `;
      expect(JSON.parse(saved[0]!.receipt!)).toEqual(queuedFirst);
    }).pipe(
      Effect.provide(
        layerProductionAttachmentToolkit(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
            adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          }),
        ),
      ),
    );
  },
);

it.effect(
  "t3_thread_send_attachments refuses archived target for clientRequestId-only retries and unkeyed sends",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const call = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              clientScope("full-access"),
            ),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const stageUpload = (name: string) =>
        Effect.gen(function* () {
          const upload = { type: "image", name, mimeType: "image/png", sizeBytes: 4 };
          const prepared = yield* call("t3_attachment_prepare_upload", { upload });
          const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
          yield* fs.writeFile(
            path.join(config.attachmentsDir, `${attachmentId}.png`),
            new Uint8Array(4),
          );
          return { ...upload, id: attachmentId };
        });

      const legacyFile = yield* stageUpload("legacy-archive.png");
      const legacyArgs = {
        threadId,
        clientRequestId: "legacy-before-archive",
        message: "Before archive",
        attachments: [legacyFile],
      };
      expect((yield* call("t3_thread_send_attachments", legacyArgs)).isError).toBe(false);

      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-for-legacy-refusal"),
        threadId,
      });

      // Both legacy clientRequestId retry and unkeyed send must be refused identically to base.
      const unkeyedFile = yield* stageUpload("unkeyed-archive.png");
      for (const args of [
        legacyArgs,
        { threadId, message: "Unkeyed after archive", attachments: [unkeyedFile] },
      ]) {
        expect(declaredFailure(yield* call("t3_thread_send_attachments", args))).toMatchObject({
          code: "invalid_request",
          message: "Unarchive the target thread before sending attachments.",
        });
      }
      expect((yield* threads.getThreadRecords(threadId, ["messages"])).messages).toHaveLength(1);
    }).pipe(
      Effect.provide(
        layerProductionAttachmentToolkit(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
            adapterRegistry: ProviderAdapterRegistry.layerSingle(
              McpToolkitSupport.makeScriptedProviderAdapter({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5",
                cwd: process.cwd(),
                capabilities: CodexProviderCapabilities,
                turns,
              }),
            ),
          }),
        ),
      ),
    );
  },
);

it.effect(
  "t3_thread_send_attachments fails closed on replay read errors without caching live status or duplicating sends",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    let receiptReadCall = 0;
    let failReceiptReadAt: number | null = null;
    let failEventReadOnce = false;
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const call = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              clientScope("full-access"),
            ),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const stageUpload = (name: string) =>
        Effect.gen(function* () {
          const upload = { type: "image", name, mimeType: "image/png", sizeBytes: 4 };
          const prepared = yield* call("t3_attachment_prepare_upload", { upload });
          const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
          yield* fs.writeFile(
            path.join(config.attachmentsDir, `${attachmentId}.png`),
            new Uint8Array(4),
          );
          return { ...upload, id: attachmentId };
        });

      const activeFile = yield* stageUpload("fault-active.png");
      expect(
        (yield* call("t3_thread_send_attachments", {
          threadId,
          mode: "queue",
          message: "Active turn",
          attachments: [activeFile],
        })).isError,
      ).toBe(false);
      yield* worker.drain();

      const queuedFile = yield* stageUpload("fault-queued.png");
      const queuedArgs = {
        threadId,
        mode: "queue" as const,
        logicalRequestId: "fault-recovery-key",
        message: "Faulted recovery",
        attachments: [queuedFile],
      };
      const first = (yield* call("t3_thread_send_attachments", queuedArgs)).structuredContent as {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
        readonly runId: RunId;
        readonly status: string;
      };
      expect(first.status).toBe("queued");

      // Cancel the queued run so any live-status fallback would wrongly return `cancelled`.
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("fault-cancel-queued"),
        threadId,
        runId: first.runId,
      });

      const assertNoSavedReceiptAndTwoMessages = Effect.gen(function* () {
        const rows = yield* sql<{ readonly receipt: string | null }>`
          SELECT receipt FROM g3_mcp_logical_requests
        `;
        expect(rows).toEqual([{ receipt: null }]);
        expect((yield* threads.getThreadRecords(threadId, ["messages"])).messages).toHaveLength(2);
      });

      const failReceiptOnCall = (callIndex: number) =>
        Effect.sync(() => {
          receiptReadCall = 0;
          failReceiptReadAt = callIndex;
        });

      // 1. Unarchived: each receipt read on the replay path (rotation check, then sender receipt read) fails closed.
      for (const callIndex of [1, 2]) {
        yield* sql`UPDATE g3_mcp_logical_requests SET receipt = NULL`;
        yield* failReceiptOnCall(callIndex);
        expect(
          declaredFailure(yield* call("t3_thread_send_attachments", queuedArgs)),
        ).toMatchObject({ code: "orchestration_error" });
        yield* assertNoSavedReceiptAndTwoMessages;
        const recovered = yield* call("t3_thread_send_attachments", queuedArgs);
        expect(recovered.isError).toBe(false);
        expect(recovered.structuredContent).toEqual(first);
      }

      // 2. Unarchived: event read fails once -> error, no receipt saved, no second message; recovers cleanly.
      yield* sql`UPDATE g3_mcp_logical_requests SET receipt = NULL`;
      failEventReadOnce = true;
      expect(declaredFailure(yield* call("t3_thread_send_attachments", queuedArgs))).toMatchObject({
        code: "orchestration_error",
      });
      yield* assertNoSavedReceiptAndTwoMessages;
      const afterEventRecovery = yield* call("t3_thread_send_attachments", queuedArgs);
      expect(afterEventRecovery.isError).toBe(false);
      expect(afterEventRecovery.structuredContent).toEqual(first);

      // Archive the target thread and fail each replay read independently.
      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("fault-archive-target"),
        threadId,
      });

      // 3. Archived: rotation check (1), archive decision (2), and sender receipt read (3) each fail closed.
      for (const callIndex of [1, 2, 3]) {
        yield* sql`UPDATE g3_mcp_logical_requests SET receipt = NULL`;
        yield* failReceiptOnCall(callIndex);
        expect(
          declaredFailure(yield* call("t3_thread_send_attachments", queuedArgs)),
        ).toMatchObject({ code: "orchestration_error" });
        yield* assertNoSavedReceiptAndTwoMessages;
        const recovered = yield* call("t3_thread_send_attachments", queuedArgs);
        expect(recovered.isError).toBe(false);
        expect(recovered.structuredContent).toEqual(first);
      }

      // 4. Archived: event read fails once -> error, no receipt saved, no second message; recovers cleanly.
      yield* sql`UPDATE g3_mcp_logical_requests SET receipt = NULL`;
      failEventReadOnce = true;
      expect(declaredFailure(yield* call("t3_thread_send_attachments", queuedArgs))).toMatchObject({
        code: "orchestration_error",
      });
      yield* assertNoSavedReceiptAndTwoMessages;
      const afterArchivedEventRecovery = yield* call("t3_thread_send_attachments", queuedArgs);
      expect(afterArchivedEventRecovery.isError).toBe(false);
      expect(afterArchivedEventRecovery.structuredContent).toEqual(first);
      expect((yield* threads.getThreadRecords(threadId, ["messages"])).messages).toHaveLength(2);
    }).pipe(
      Effect.provide(
        layerProductionAttachmentToolkit(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
            adapterRegistry: ProviderAdapterRegistry.layerSingle(
              McpToolkitSupport.makeScriptedProviderAdapter({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5",
                cwd: process.cwd(),
                capabilities: CodexProviderCapabilities,
                turns,
              }),
            ),
          }),
          {
            receiptRepo: Layer.effect(
              OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
              Effect.map(
                OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository,
                (real) =>
                  OrchestrationCommandReceipts.OrchestrationCommandReceiptRepository.of({
                    ...real,
                    getByCommandId: (input) => {
                      if (failReceiptReadAt !== null) {
                        receiptReadCall += 1;
                        if (receiptReadCall === failReceiptReadAt) {
                          failReceiptReadAt = null;
                          return Effect.fail({
                            _tag: "PersistenceSqlError",
                            operation: "test.receiptRead",
                            detail: "simulated receipt read failure",
                          } as never);
                        }
                      }
                      return real.getByCommandId(input);
                    },
                  }),
              ),
            ).pipe(Layer.provide(OrchestrationCommandReceipts.layer)),
            eventStore: Layer.effect(
              OrchestrationEventStore.OrchestrationEventStore,
              Effect.map(OrchestrationEventStore.OrchestrationEventStore, (real) =>
                OrchestrationEventStore.OrchestrationEventStore.of({
                  ...real,
                  readAgentEvents: (input) => {
                    if (failEventReadOnce) {
                      failEventReadOnce = false;
                      return Stream.fail({
                        _tag: "PersistenceSqlError",
                        operation: "test.eventRead",
                        detail: "simulated event read failure",
                      } as never);
                    }
                    return real.readAgentEvents(input);
                  },
                }),
              ),
            ).pipe(Layer.provide(OrchestrationEventStore.layer)),
          },
        ),
      ),
    );
  },
);
