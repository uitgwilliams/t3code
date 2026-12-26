import {
  OrchestratorMcpFailure,
  ORCHESTRATOR_MCP_THREAD_LIST_SUMMARY_KEYS,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpTaskResponse,
  type OrchestratorMcpThreadListResponse,
} from "@t3tools/contracts/orchestratorMcp";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import { readCaller } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import * as Struct from "effect/Struct";
import { wantsFullListResponse } from "../../responseDetail.ts";

function compactTask(
  result: OrchestratorMcpDelegateTaskResult,
  summaryAlreadyRead?: true,
): typeof OrchestratorMcpTaskResponse.Type {
  return {
    taskId: result.taskId,
    childThreadId: result.childThreadId,
    childRunId: result.childRunId,
    status: result.status,
    ...(result.remoteChild === undefined ? {} : { remoteChild: result.remoteChild }),
    ...(result.link === undefined ? {} : { link: result.link }),
    ...(result.next === undefined ? {} : { next: result.next }),
    ...(result.workState === "result_available" ? {} : { workState: result.workState }),
    ...(result.hasPendingChildRuns ? { hasPendingChildRuns: true } : {}),
    ...(result.runs === undefined ? {} : { runs: result.runs }),
    ...(result.hasPendingQuestion ? { hasPendingQuestion: true } : {}),
    ...(result.pendingApproval === null ? {} : { pendingApproval: result.pendingApproval }),
    ...(result.waitTimedOut ? { waitTimedOut: true } : {}),
    ...(result.executedModel != null && result.executedModel !== result.model
      ? { executedModel: result.executedModel }
      : {}),
    ...(result.turnTokenUsage === undefined ? {} : { turnTokenUsage: result.turnTokenUsage }),
    ...(result.usageLimits === undefined ? {} : { usageLimits: result.usageLimits }),
    ...(summaryAlreadyRead
      ? { summaryAlreadyRead }
      : result.summary !== null
        ? { summary: result.summary }
        : {}),
    ...(result.latestTerminalRunId !== null && result.latestTerminalRunId !== result.childRunId
      ? { latestTerminalRunId: result.latestTerminalRunId }
      : {}),
    ...(result.latestTerminalStatus !== null && result.latestTerminalStatus !== result.status
      ? { latestTerminalStatus: result.latestTerminalStatus }
      : {}),
    ...(result.latestTerminalSummary !== null && result.latestTerminalSummary !== result.summary
      ? { latestTerminalSummary: result.latestTerminalSummary }
      : {}),
    ...(result.resultContextTransferId === null
      ? {}
      : { resultContextTransferId: result.resultContextTransferId }),
    ...(result.latestTerminalResultContextTransferId == null ||
    result.latestTerminalResultContextTransferId === result.resultContextTransferId
      ? {}
      : { latestTerminalResultContextTransferId: result.latestTerminalResultContextTransferId }),
  };
}

const threadListResponse = (
  detail: "full" | undefined,
  page: typeof OrchestratorMcpThreadListResponse.Type,
): Effect.Effect<
  typeof OrchestratorMcpThreadListResponse.Type,
  never,
  McpInvocationContext.McpInvocationContext
> =>
  wantsFullListResponse(detail).pipe(
    Effect.map((full) =>
      full
        ? page
        : {
            ...page,
            threads: page.threads.map(Struct.pick(ORCHESTRATOR_MCP_THREAD_LIST_SUMMARY_KEYS)),
          },
    ),
  );

// A linked machine with Thread groups on answers with groups; this machine's setting still decides.
const groupsHidden = Effect.map(
  McpInvocationContext.McpInvocationContext,
  (scope) => scope.threadGroups !== true,
);
const withoutGroup = <T extends object>(thread: T): T => {
  if (!("group" in thread)) return thread;
  const { group: _, ...rest } = thread;
  return rest as T;
};

const UNMATCHED_WAIT_CODES = {
  finished: "task_not_found_finished",
  never_listed: "task_not_found_never_listed",
  foreground_subagent: "task_owned_by_foreground_subagent",
} as const;

const handlers = {
  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  ),
  delegate_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.delegateTask(scope, input);
      return input.detail === "full" ? result : compactTask(result);
    }),
  ),
  task_status: McpToolAccess.actsAsCaller(({ taskId, detail }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.taskStatus(scope, taskId, detail !== "full");
      return detail === "full" ? result : compactTask(result, result.summaryAlreadyRead);
    }),
  ),
  task_cancel: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.cancelTask(scope, input);
    }),
  ),
  t3_workflow_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const { threads } = yield* readCaller();
        return yield* threads.stopWorkflow(input).pipe(
          Effect.as({}),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unavailable" || cause.reason === "stop-failed"
                    ? "orchestration_error"
                    : "invalid_request",
                message: cause.message,
              }),
          ),
        );
      }),
  ),
  // Claude can start a turn by itself before T3 starts its run, so a live-run check would refuse the mark.
  t3_background_wait: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_background_wait");
      return yield* threads
        .awaitBackgroundTasks({
          threadId: caller.thread.threadId,
          taskIds: input.taskIds,
          awaited: input.waiting ?? true,
          needsUserAction: input.needsUserAction === true,
        })
        .pipe(
          Effect.mapError((cause) => {
            const failure = new OrchestratorMcpFailure({
              code:
                cause.reason === "unmatched" && cause.unmatchedKind !== "foreground_subagent"
                  ? "task_not_found"
                  : cause.reason === "unmatched" ||
                      cause.reason === "unsupported" ||
                      cause.reason === "user_action_unsupported"
                    ? "invalid_request"
                    : "orchestration_error",
              message: cause.message,
            });
            // Analytics also learns why nothing matched.
            return cause.unmatchedKind === undefined
              ? failure
              : Object.defineProperty(failure, ToolFailures.FailureCode, {
                  value: UNMATCHED_WAIT_CODES[cause.unmatchedKind],
                });
          }),
        );
    }),
  ),
  schedule_task: McpToolAccess.either(
    (input) => input.scheduledTaskId === undefined,
    McpToolAccess.startsThreads(
      () => ({}),
      ({ prompt, schedule, ...input }) =>
        Effect.gen(function* () {
          if (prompt === undefined || schedule === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A new scheduled task needs `prompt` and `schedule`.",
            });
          }
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.scheduleTask(scope, { ...input, prompt, schedule });
        }),
      // A scheduled run starts long after its caller, with nothing to carry the link.
      { refused: "schedule tasks in this environment" },
    ),
    McpToolAccess.writes(
      ({
        scheduledTaskId,
        prompt,
        title,
        schedule,
        enabled,
        freshSession,
        bindToCurrentThread,
        modelRoute,
        sendMode,
      }) =>
        Effect.gen(function* () {
          if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.updateScheduledTask(scope, {
            scheduledTaskId,
            prompt,
            title,
            schedule,
            enabled,
            freshSession,
            bindToCurrentThread,
            modelRoute,
            sendMode,
          });
        }),
    ),
  ),
  list_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTasks(scope, input);
    }),
  ),
  delete_scheduled_task: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteScheduledTask(scope, input);
    }),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestSecret(scope, input);
    }),
  ),
  create_threads: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.createThreads(scope, input);
    }),
  ),
  t3_thread_list: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const page = yield* service.listThreads(scope, input);
        return yield* threadListResponse(input.detail, page);
      }),
    ),
    (input, _environmentId, listed) =>
      Effect.flatMap(groupsHidden, (hidden) =>
        threadListResponse(
          input.detail,
          hidden ? { ...listed, threads: listed.threads.map(withoutGroup) } : listed,
        ),
      ),
  ),
  t3_thread_read: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        if (input.messageId !== undefined) {
          return yield* service.readThreadReceipt(scope, {
            threadId: input.threadId,
            messageId: input.messageId,
          });
        }
        return yield* service.readThread(
          scope,
          input.detail === "full"
            ? input
            : { ...input, limit: input.limit ?? 5, runLimit: input.runLimit ?? 1 },
        );
      }),
    ),
    (input, _environmentId, read) => {
      if ("receipt" in read) return Effect.succeed(read);
      if (input.messageId !== undefined) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The linked environment did not return a send receipt result.",
          }),
        );
      }
      return Effect.map(McpInvocationContext.McpInvocationContext, (scope) => {
        const page = OrchestratorMcpService.threadReadPageFor(scope, input, read);
        return scope.threadGroups === true ? page : { ...page, thread: withoutGroup(page.thread) };
      });
    },
  ),
  t3_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  t3_thread_send: McpToolAccess.afterForwarding(
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.sendToThread(scope, input);
        }),
    ),
    // There the thread's parent is here, so only this side can make a follow-up a task.
    (input, environmentId, sent) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.recordForwardedSend(scope, environmentId, input, sent);
      }),
  ),
  t3_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  ),
  t3_thread_handoff: McpToolAccess.writesThreads(
    () => [],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const handoff = yield* ThreadHandoff.ThreadHandoff;
        // An agent only asks: the user confirms in the thread and picks the machine.
        const proposed = yield* handoff
          .propose(scope, {
            environmentId: input.environmentId,
            projectId: input.projectId,
            continuationPrompt: input.continuationPrompt,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code:
                    error.reason === "not_found"
                      ? "thread_not_found"
                      : error.reason === "refused"
                        ? "invalid_request"
                        : "orchestration_error",
                  message: error.message,
                }),
            ),
          );
        return {
          state: "proposed" as const,
          environmentId: proposed.environmentId ?? null,
          label: proposed.label ?? null,
          message: `The user was asked to confirm the move${
            proposed.label === undefined ? "" : ` to ${proposed.label}`
          } in a card. End your turn: the thread moves if they accept and stays here if they decline. Do not ask again.`,
        };
      }),
  ),
  t3_environment_links: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      return yield* forwarding.links(scope);
    }),
  ),
  // A link lets every agent here reach the other environment, so it is an
  // environment setting: full access, and never for linked work.
  t3_environment_link: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const requests = yield* PeerLinkRequests.PeerLinkRequests;
      return yield* requests.request(scope, input);
    }),
  ),
  t3_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const result = yield* links
        .unlink(environmentId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return { environmentId, ...result };
    }),
  ),
  t3_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.interruptThread(scope, input);
      }),
  ),
  t3_thread_force_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.forceStopThread(scope, input);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
