import * as NodeUtil from "node:util";
import {
  CommandId,
  MessageId,
  ScheduledTaskId,
  ThreadId,
  type ProjectId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import {
  managedPolicyDeniedMessage,
  managedRuntimeModeDenial,
} from "@t3tools/contracts/managedPolicy";
import {
  type OrchestrationV2Run,
  OrchestrationV2ThreadReference,
} from "@t3tools/contracts/orchestrationV2";
import {
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskWebhookDeliveryId,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskListRunsInput,
  type ScheduledTaskListRunsResult,
  ScheduledTaskModelRoute,
  ScheduledTaskRun,
  type ScheduledTaskRunTrigger,
} from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Duration from "effect/Duration";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorThreadMovedError,
} from "../orchestration-v2/Orchestrator.ts";
import { isRefusedPromptNotice } from "../orchestration-v2/refusedPrompt.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  usageLimitContinuationChain,
  usageLimitRecoveryResetAt,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { MAX_OVERDUE_ARM_MS } from "../orchestration-v2/usageLimitRecovery.ts";
import {
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  makeSlotCorrections,
  nextScheduledRunAt,
  rezonedFixedTimeSlot,
} from "./Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import {
  acceptWebhookDedupe,
  acceptImmediateWebhookDedupe,
  releaseWebhookReplay,
  decodePendingTask,
  encodePendingTask,
  decodePendingRequest,
  dedupeError,
  encodePendingRequest,
} from "./webhookDedupe.ts";
import { describeFailedWebhookFilter, findFailedWebhookFilter } from "./webhookFilter.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import { routineSpan } from "@t3tools/shared/observability";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  NO_MODEL_ROUTE_RESOLUTION,
  modelRouteHold,
  resolveScheduledTaskModelRoute,
  type ScheduledTaskModelRouteResolution,
} from "./modelRouteResolver.ts";
import {
  coordinatorHoldBackoffMs,
  decodeHeldRoute,
  decodeTimerRoute,
  encodeHeldRoute,
  encodeTimerRoute,
  resolveScheduledTimerSlot,
  timerScheduleStillEligible,
  timerStillEligible,
  type TimerAttempt,
} from "./strictTimerRecovery.ts";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const directRunFireKey = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime, trigger: string) =>
  `${taskId}:${DateTime.toEpochMillis(startedAt)}:${trigger}`;

function occurrenceIdentity(
  taskId: ScheduledTaskId,
  startedAt: DateTime.DateTime,
  trigger: ScheduledTaskRunTrigger,
  deliveryId?: string,
  consumeToken?: string,
) {
  const fireKey =
    deliveryId === undefined
      ? [directRunFireKey(taskId, startedAt, trigger), consumeToken].filter(Boolean).join(":")
      : `${taskId}:webhook:${deliveryId}`;
  return {
    fireKey,
    trigger,
    deliveryId,
    commandId: CommandId.make(`scheduled-task:${fireKey}`),
    messageId: MessageId.make(`scheduled-task-message:${fireKey}`),
  };
}

class StrictRouteProjectChanged extends Schema.TaggedError<StrictRouteProjectChanged>()(
  "StrictRouteProjectChanged",
  {},
) {}

type StrictTimerRetry = {
  readonly attempt: TimerAttempt;
  readonly startedAt: DateTime.DateTime;
  readonly storedRoute: string;
};

const TIMER_RECOVERY_CHANGED = "The scheduled occurrence changed before it could be retried.";
const TIMER_RECOVERY_UNVERIFIED = "The original scheduled dispatch could not be verified.";
const TIMER_RECOVERY_INTERRUPTED = "The retry of this scheduled occurrence was interrupted.";

const directRunCommandIds = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime) =>
  ["scheduled", "manual"].map(
    (trigger) => `scheduled-task:${directRunFireKey(taskId, startedAt, trigger)}`,
  );
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isStrictRouteProjectChanged = Schema.is(StrictRouteProjectChanged);
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const isThreadLaunchError = Schema.is(ThreadLaunchService.ThreadLaunchError);
const isOrchestratorThreadMovedError = Schema.is(OrchestratorThreadMovedError);
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const GATE_TIMEOUT = "60 seconds";
const GATE_RETRY_DELAY = "5 minutes";
const GATE_RETRY_WINDOW_MS = 60 * 60 * 1000;
const WEBHOOK_DELIVERY_RETENTION = 50;
const WEBHOOK_DEDUPE_DELIVERY_RETENTION = 20;
const WEBHOOK_FILTERED_DELIVERY_RETENTION = 20;
const WEBHOOK_DEDUPE_LOG_PER_MINUTE = 10;
const WEBHOOK_FILTERED_LOG_PER_MINUTE = 10;
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
const loggedWebhookPrompt = (prompt: string) =>
  prompt.slice(
    0,
    splitsSurrogatePair(prompt, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT)
      ? WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT - 1
      : WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT,
  );
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
// Enforce the relay's per-task/minute limit here too; tunnel hostnames are public.
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);

interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "t3/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

class WebhookDeliverySkipped extends Schema.TaggedError<WebhookDeliverySkipped>()(
  "WebhookDeliverySkipped",
  { reason: Schema.String },
) {}
const isWebhookDeliverySkipped = Schema.is(WebhookDeliverySkipped);

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
}

export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "coalesced"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "filtered"
  | "not_found"
  | "blocked_by_policy"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskRun = Schema.decodeUnknownEffect(ScheduledTaskRun);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeCreatedFromJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ThreadReference),
);
const ConsumeClaim = Schema.Struct({
  token: Schema.String,
  nextRunAt: Schema.String,
  threadId: Schema.NullOr(ThreadId),
});
type ConsumeClaim = typeof ConsumeClaim.Type;
const decodeConsumeClaim = Schema.decodeUnknownOption(Schema.fromJsonString(ConsumeClaim));
const CONSUME_UNVERIFIED =
  "Run paused because the server could not verify delivery. The claimed schedule was not restored.";

const ModelSelectionJson = Schema.fromJsonString(ScheduledTask.fields.modelSelection);
const ModelRouteJson = Schema.fromJsonString(ScheduledTaskModelRoute);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(ModelSelectionJson);
const encodeModelSelectionJson = Schema.encodeEffect(ModelSelectionJson);
const decodeModelRouteJson = Schema.decodeUnknownEffect(ModelRouteJson);
const encodeModelRouteJson = Schema.encodeEffect(ModelRouteJson);
const ManualRunRouteJson = Schema.fromJsonString(
  Schema.Struct({
    ...ScheduledTaskModelRoute.fields,
    _runToken: Schema.String,
  }),
);
const decodeManualRunRoute = Schema.decodeUnknownOption(ManualRunRouteJson);
const encodeManualRunRoute = Schema.encodeEffect(ManualRunRouteJson);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly send_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly model_route_json: string | null;
  readonly last_run_model_route_json: string | null;
  readonly last_run_resolved_model_selection_json: string | null;
  readonly last_run_model_route_fallback: number;
  readonly last_run_model_route_error: string | null;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_from_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly consumed_run_at: string | null;
  readonly consume_claim_json: string | null;
  readonly last_run_at: string | null;
  readonly last_succeeded_at: string | null;
  readonly last_run_webhook_delivery_id?: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly last_run_queued: number;
  readonly pending_outcome_message_id: MessageId | null;
  readonly run_count: number;
  readonly gate_script: string | null;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
}

interface ScheduledTaskRunRow {
  readonly id: number;
  readonly task_id: string;
  readonly fire_key: string;
  readonly trigger: string;
  readonly started_at: string;
  readonly completed_at: string | null;
  readonly status: string;
  readonly error: string | null;
  readonly thread_id: string | null;
  readonly model_route_json: string | null;
  readonly resolved_model_selection_json: string | null;
  readonly model_route_fallback: number;
  readonly model_route_error: string | null;
}

interface WebhookDeliverySummaryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly headers_json: string;
  readonly body_bytes: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly pending_window: number;
  readonly pending_held: number;
  readonly error: string | null;
}

export type ScheduledTaskWithOutcome = ScheduledTask & { readonly lastSucceededAt?: string | null };

type ScheduledTaskListWithOutcomes = Omit<ScheduledTaskListResult, "tasks"> & {
  readonly tasks: ReadonlyArray<ScheduledTaskWithOutcome>;
};

interface WebhookDeliveryRow extends WebhookDeliverySummaryRow {
  readonly query: string;
  readonly body: string;
  readonly body_truncated: number;
  readonly rendered_prompt: string | null;
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly list: () => Effect.Effect<ScheduledTaskListWithOutcomes, ScheduledTaskError>;
    readonly find: (
      id: ScheduledTaskId,
    ) => Effect.Effect<ScheduledTaskWithOutcome | null, ScheduledTaskError>;
    /** Like `find`, but waits out a run in progress so `nextRunAt` reflects its completion. */
    readonly findSettled: (
      id: ScheduledTaskId,
    ) => Effect.Effect<ScheduledTaskWithOutcome | null, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListWithOutcomes, ScheduledTaskError>;
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /** Deletes only tasks that still target this thread, including their webhook deliveries. */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    /** Points tasks bound to these threads at the project the threads moved to. */
    readonly moveThreadTasks: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** The dispatched thread, or null if dispatch failed; leaves the task's binding unchanged. */
    readonly runNow: (
      input: ScheduledTaskRunNowInput,
    ) => Effect.Effect<
      ScheduledTaskRunNowResult & { readonly threadId: ThreadId | null },
      ScheduledTaskError
    >;
    readonly listRuns: (
      input: ScheduledTaskListRunsInput,
    ) => Effect.Effect<ScheduledTaskListRunsResult, ScheduledTaskError>;
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /** Verifies, logs and dispatches; returns after logging while the run continues in the background. */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
  }
>()("t3/scheduledTasks/ScheduledTaskService") {}

/** Ends timed runs at shutdown while the services they call still work. */
export class ScheduledTimers extends Context.Service<
  ScheduledTimers,
  {
    /** Starts no more timed runs and cuts off those in flight, so the next startup recovers them. */
    readonly stop: Effect.Effect<void>;
  }
>()("t3/scheduledTasks/ScheduledTaskService/ScheduledTimers") {}

/** Leaves most of the launcher's 5 s shutdown grace to the steps that follow. */
const TIMED_RUN_STOP_TIMEOUT = Duration.seconds(2);

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
const RUN_HISTORY_RETENTION = 200;
const DEFAULT_RUN_HISTORY_LIMIT = 50;
const HELD_OCCURRENCE_ERROR =
  "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
const UNSUCCESSFUL_RUN_ERRORS = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
} as const;
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
  intervalDueAt?: string | null,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    // An interval keeps the cadence of the slot that was due.
    const dueAt =
      task.schedule.type === "interval" && intervalDueAt != null
        ? Option.getOrUndefined(DateTime.make(intervalDueAt))
        : undefined;
    const next = nextScheduledRunAt(task.schedule, from, dueAt);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * Next run after a run that started at `lastRunAt`. A one-time task counts from that
 * start, so a manual run that began before its time does not use it up. The others
 * never count from before it: a wall clock that steps back mid-run (WSL2 does) would
 * otherwise hand out the slot that just fired again.
 */
function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt">,
  now: DateTime.Zoned,
  intervalDueAt?: string | null,
): string | null {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  if (Option.isNone(startedAt)) return nextRunAt(task, now, intervalDueAt);
  return nextRunAt(
    task,
    task.schedule.type === "once"
      ? startedAt.value
      : DateTime.max(DateTime.setZone(startedAt.value, now.zone), now),
    intervalDueAt,
  );
}

function nextRunAfterInterruptedRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt" | "nextRunAt">,
  now: DateTime.Zoned,
  intervalDueAt?: string | null,
): string | null {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  // A clock step back across the interrupted slot must not hide it.
  const recoveryTime = Option.isSome(startedAt)
    ? DateTime.max(DateTime.setZone(startedAt.value, now.zone), now)
    : now;
  const slot = task.enabled ? currentFixedTimeSlot(task.schedule, recoveryTime) : null;
  const laterOccurrence = slot === null ? null : nextScheduledRunAt(task.schedule, slot);
  const scheduledNext = task.nextRunAt === null ? Option.none() : DateTime.make(task.nextRunAt);
  // A slot still on time that came after the interrupted run started was never sent,
  // unless an edit or re-enable during the run already saved a later occurrence. A
  // stored time between the two (another host zone's today) still means today's slot.
  return slot !== null &&
    Option.isSome(startedAt) &&
    DateTime.toEpochMillis(startedAt.value) < DateTime.toEpochMillis(slot) &&
    !(
      laterOccurrence !== null &&
      Option.isSome(scheduledNext) &&
      DateTime.toEpochMillis(scheduledNext.value) >= DateTime.toEpochMillis(laterOccurrence)
    )
    ? iso(slot)
    : nextRunAfterRun(task, now, intervalDueAt);
}

function nextRunAfterTimerRecovery(task: ScheduledTask, now: DateTime.Zoned, dueAt: string) {
  return task.nextRunAt === dueAt ? nextRunAfterInterruptedRun(task, now, dueAt) : task.nextRunAt;
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  if (isOrchestratorDispatchError(failure) && typeof failure.cause === "string") {
    return userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure);
  }
  // A launch's string causes are its own short reasons, such as "Project no longer exists.";
  // its message only names the command id and step.
  if (isThreadLaunchError(failure) && typeof failure.cause === "string") {
    return failure.cause;
  }
  return errorMessage(failure);
}

/** A thread that moved to another environment refuses every later run here too. */
function threadMovedAway(cause: Cause.Cause<unknown>): boolean {
  const failure = Cause.squash(cause);
  return isOrchestratorThreadMovedError(failure) && failure.state === "departed";
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
const decodeRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook = schedule.type === "webhook" ? webhookEndpoint(row, origin) : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    const modelRoute =
      row.model_route_json === null ? undefined : yield* decodeModelRouteJson(row.model_route_json);
    const hasLastRunRoute = row.last_run_model_route_json !== null;
    const resolvedModelSelection =
      hasLastRunRoute && row.last_run_resolved_model_selection_json !== null
        ? yield* decodeModelSelectionJson(row.last_run_resolved_model_selection_json)
        : null;
    const task = yield* decodeTask({
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      sendMode: row.send_mode,
      workspaceStrategy,
      modelSelection,
      ...(modelRoute === undefined ? {} : { modelRoute }),
      ...(hasLastRunRoute
        ? {
            resolvedModelSelection,
            modelRouteFallback: row.last_run_model_route_fallback === 1,
            modelRouteError: row.last_run_model_route_error,
          }
        : {}),
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      ...(row.created_from_json === null
        ? {}
        : { createdFrom: yield* decodeCreatedFromJson(row.created_from_json) }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      ...(row.last_run_queued === 1 ? { lastRunQueued: true } : {}),
      ...(row.pending_outcome_message_id === null || row.last_run_status !== "succeeded"
        ? {}
        : { lastRunInProgress: true }),
      runCount: row.run_count,
      ...(row.gate_script === null ? {} : { gateScript: row.gate_script }),
      ...(webhook === undefined ? {} : { webhook }),
    });
    return { ...task, lastSucceededAt: row.last_succeeded_at };
  },
  (effect, row, _origin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

const decodeRunRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRunRow) {
    const modelRoute =
      row.model_route_json === null ? null : yield* decodeModelRouteJson(row.model_route_json);
    const resolvedModelSelection =
      row.resolved_model_selection_json === null
        ? null
        : yield* decodeModelSelectionJson(row.resolved_model_selection_json);
    return yield* decodeTaskRun({
      id: row.id,
      taskId: row.task_id,
      fireKey: row.fire_key,
      trigger: row.trigger,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      status: row.status,
      error: row.error,
      threadId: row.thread_id,
      modelRoute,
      resolvedModelSelection,
      modelRouteFallback: row.model_route_fallback === 1,
      modelRouteError: row.model_route_error,
    });
  },
  (effect, row) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task run row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `.pipe(NodeSqliteClient.readOnly);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      if (task.nextRunAt === null) continue;
      const dueAt = DateTime.make(task.nextRunAt);
      if (Option.isNone(dueAt)) {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      } else if (DateTime.isLessThanOrEqualTo(dueAt.value, now)) {
        // Expanded years such as +010000 sort before ordinary ISO dates in SQLite.
        tasks.push(task);
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const commandReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const orchestrationEvents = yield* EventStore.EventStoreV2;
    const serviceScope = yield* Effect.scope;
    // Every outcome write names its own run, so a newer run's watch replaces the task's last one.
    // A steering task would otherwise leave one watch per occurrence on a turn that never ends.
    const outcomeWatches = yield* FiberMap.make<string>();
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const processRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
    // Scratch, and a plain folder holding no repository, cannot hold a worktree; a plain
    // folder that holds repositories gets a task folder, as a hand-started thread does.
    // Checked at fire time too: rows saved before this fallback, or whose folder has
    // since changed, still carry a worktree strategy.
    const resolveWorkspaceStrategy = Effect.fn("ScheduledTaskService.resolveWorkspaceStrategy")(
      function* (projectId: ProjectId, strategy: ScheduledTask["workspaceStrategy"]) {
        if (strategy.type !== "worktree") return strategy;
        if (yield* managedFolders.isScratchProject(projectId)) return { type: "root" } as const;
        if ((strategy.repositories ?? []).length > 0) return strategy;
        if (!(yield* threadLaunch.isNonGitProject(projectId))) return strategy;
        const resolved = yield* threadLaunch
          .resolveClientWorkspaceStrategy({ projectId, workspaceStrategy: strategy })
          .pipe(Effect.orElseSucceed(() => strategy));
        return resolved.type === "root" ? resolved : strategy;
      },
    );
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const withPolicy = (task: ScheduledTaskWithOutcome): ScheduledTaskWithOutcome =>
      webhookPolicyBlock !== undefined && task.schedule.type === "webhook"
        ? { ...task, blockedByPolicy: webhookPolicyBlock }
        : task;
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    // Include creation time so late deliveries cannot decrement a recreated task's count.
    const webhookQueued = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDedupeLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const pendingInFlight = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookFilteredLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    type PendingRunRecovery =
      | { readonly trigger: "scheduled"; readonly startedAt: string }
      | { readonly trigger: "manual"; readonly startedAt: string; readonly runToken: string };
    const timedRuns = yield* Scope.fork(serviceScope, "parallel");
    // A send that outlasts the interrupt can also fail on a service shutdown closed under it.
    const cutOffByShutdown = (cause: Cause.Cause<unknown>) =>
      timedRuns.state._tag === "Closed" && Cause.hasInterrupts(cause);
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    const interruptedTimers = yield* Ref.make<ReadonlyMap<ScheduledTaskId, PendingRunRecovery>>(
      new Map(),
    );
    const recoveringTimers = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    const resumeTimerOnPoll = (id: ScheduledTaskId, startedAt: string) =>
      Ref.update(interruptedTimers, (entries) =>
        new Map(entries).set(id, { trigger: "scheduled", startedAt }),
      );
    const resumeManualOnPoll = (id: ScheduledTaskId, startedAt: string, runToken: string) =>
      Ref.update(interruptedTimers, (entries) =>
        new Map(entries).set(id, { trigger: "manual", startedAt, runToken }),
      );
    const decodeManualRecoveryRoute = (
      row: ScheduledTaskRow,
      pending: { readonly startedAt: string; readonly runToken: string },
    ): ScheduledTaskModelRoute | null => {
      if (
        row.last_run_status !== "running" ||
        row.last_run_at !== pending.startedAt ||
        row.last_run_webhook_delivery_id !== null ||
        row.last_run_model_route_json === null ||
        Option.isSome(decodeTimerRoute(row.last_run_model_route_json))
      ) {
        return null;
      }
      const route = decodeManualRunRoute(row.last_run_model_route_json);
      if (
        Option.isNone(route) ||
        route.value.strict !== true ||
        route.value._runToken !== pending.runToken
      ) {
        return null;
      }
      const { _runToken: _ignoredToken, ...modelRoute } = route.value;
      return modelRoute;
    };
    const clearPendingRecovery = (id: ScheduledTaskId) =>
      Ref.update(interruptedTimers, (entries) => {
        if (!entries.has(id)) return entries;
        const next = new Map(entries);
        next.delete(id);
        return next;
      });
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const pendingWebhooks = DueHint.make();
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );

    const selectAllRows = () =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        model_route_json,
        last_run_model_route_json,
        last_run_resolved_model_selection_json,
        last_run_model_route_fallback,
        last_run_model_route_error,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_from_json,
        created_at,
        updated_at,
        next_run_at,
        consumed_run_at,
        consume_claim_json,
        last_run_at,
        last_succeeded_at,
        last_run_webhook_delivery_id,
        last_run_status,
        last_run_error,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        gate_script,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* selectAllRows();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(
        rows,
        (row) => decodeRow(row, origin).pipe(Effect.map(withPolicy)),
        { concurrency: 1 },
      );
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        model_route_json,
        last_run_model_route_json,
        last_run_resolved_model_selection_json,
        last_run_model_route_fallback,
        last_run_model_route_error,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_from_json,
        created_at,
        updated_at,
        next_run_at,
        consumed_run_at,
        consume_claim_json,
        last_run_at,
        last_succeeded_at,
        last_run_webhook_delivery_id,
        last_run_status,
        last_run_error,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        gate_script,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);

    const findTaskWithRow = Effect.fn("ScheduledTaskService.findTaskWithRow")(function* (
      id: ScheduledTaskId,
      origin?: WebhookOrigin | null,
    ) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        row,
        task: withPolicy(
          yield* decodeRow(row, origin === undefined ? yield* readWebhookOrigin : origin),
        ),
      };
    });

    const findTask = Effect.fn("ScheduledTaskService.findTask")(function* (
      id: ScheduledTaskId,
      origin?: WebhookOrigin | null,
    ) {
      const entry = yield* findTaskWithRow(id, origin);
      return entry?.task ?? null;
    });

    // A run's turn can finish before runTask records it, so wait for the completion write.
    const findSettled = Effect.fn("ScheduledTaskService.findSettled")(function* (
      id: ScheduledTaskId,
    ) {
      // Subscribe before reading so a write between the read and the wait still wakes it.
      const subscription = yield* PubSub.subscribe(changesPubSub);
      while (true) {
        const task = yield* findTask(id);
        if (task?.lastRunStatus !== "running") return task;
        yield* PubSub.take(subscription);
      }
    }, Effect.scoped);

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = random.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // Record edits even when intervening saves restore the same schedule and holder.
    const invalidateTimerRetry = sql`
      CASE WHEN json_valid(scheduled_tasks.last_run_model_route_json) THEN
        CASE WHEN json_extract(scheduled_tasks.last_run_model_route_json, '$._strictTimer.version') = 1
          THEN json_set(scheduled_tasks.last_run_model_route_json, '$._strictTimer.state', 'invalidated')
          ELSE scheduled_tasks.last_run_model_route_json END
        ELSE scheduled_tasks.last_run_model_route_json END
    `;
    const invalidateTimerAndHold = sql`
      CASE WHEN json_valid(scheduled_tasks.last_run_model_route_json)
        AND json_type(scheduled_tasks.last_run_model_route_json) = 'object' THEN
        CASE
          WHEN json_extract(scheduled_tasks.last_run_model_route_json, '$._strictTimer.version') = 1
            THEN json_set(
              scheduled_tasks.last_run_model_route_json,
              '$._strictTimer.state', 'invalidated',
              '$._holdCancelled', json('true')
            )
          WHEN json_extract(scheduled_tasks.last_run_model_route_json, '$._hold.version') = 1
            THEN json_set(scheduled_tasks.last_run_model_route_json, '$._hold.cancelled', json('true'))
          ELSE json_set(scheduled_tasks.last_run_model_route_json, '$._holdCancelled', json('true'))
        END
      ELSE scheduled_tasks.last_run_model_route_json END
    `;

    // Run transitions own run-state columns; settings saves must not overwrite them.
    // Check existence in the write so edits cannot undo concurrent deletion.
    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      sendMode: ScheduledTaskUpsertInput["sendMode"],
      /** The schedule this save read, when it left the schedule unchanged. */
      keptSchedule: ScheduledTask["schedule"] | null,
      /** The thread this save unbinds; any other stored thread is kept. */
      unboundThreadId: ThreadId | null,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        readonly secretChanged: boolean;
      },
      modelRouteChanged: boolean,
      /** Normal next_run_at for this schedule at save time; restored when a save cancels an active Hold. */
      restoredNextRunAt: string | null,
    ) => {
      const nextThreadIdExpr = sql`CASE
        WHEN excluded.thread_mode = 'new_thread' THEN NULL
        WHEN excluded.project_id != scheduled_tasks.project_id THEN excluded.thread_id
        ELSE COALESCE(excluded.thread_id, NULLIF(scheduled_tasks.thread_id, ${unboundThreadId}))
      END`;
      const cancelsHold = sql`(
        ${keptSchedule === null ? 1 : 0} = 1
        OR (${modelRouteChanged ? 1 : 0} = 1 AND (
          (scheduled_tasks.model_route_json IS NULL) != (excluded.model_route_json IS NULL)
          OR (
            scheduled_tasks.model_route_json IS NOT NULL
            AND (
              trim(json_extract(scheduled_tasks.model_route_json, '$.role')) IS NOT trim(json_extract(excluded.model_route_json, '$.role'))
              OR trim(json_extract(scheduled_tasks.model_route_json, '$.class')) IS NOT trim(json_extract(excluded.model_route_json, '$.class'))
              OR json_extract(scheduled_tasks.model_route_json, '$.strict') IS NOT json_extract(excluded.model_route_json, '$.strict')
            )
          )
        ))
        OR excluded.enabled != scheduled_tasks.enabled
        OR excluded.project_id != scheduled_tasks.project_id
        OR (${nextThreadIdExpr}) IS NOT scheduled_tasks.thread_id
      )`;
      const hasActiveScheduledHold = sql`(
        json_valid(scheduled_tasks.last_run_model_route_json)
        AND scheduled_tasks.next_run_at IS NOT NULL
        AND (
          (
            scheduled_tasks.last_run_status = 'held'
            AND json_extract(scheduled_tasks.last_run_model_route_json, '$._hold.version') = 1
            AND COALESCE(json_extract(scheduled_tasks.last_run_model_route_json, '$._hold.cancelled'), 0) != 1
            AND COALESCE(json_extract(scheduled_tasks.last_run_model_route_json, '$._hold.trigger'), 'scheduled') != 'manual'
            AND json_extract(scheduled_tasks.last_run_model_route_json, '$._hold.retryAt') = scheduled_tasks.next_run_at
          )
          OR (
            scheduled_tasks.last_run_status = 'running'
            AND json_extract(scheduled_tasks.last_run_model_route_json, '$._strictTimer.version') = 1
            AND COALESCE(json_extract(scheduled_tasks.last_run_model_route_json, '$._holdCancelled'), 0) != 1
            AND json_extract(scheduled_tasks.last_run_model_route_json, '$._strictTimer.holdRetryAt') = scheduled_tasks.next_run_at
          )
        )
      )`;
      return sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          thread_mode,
          send_mode,
          workspace_strategy_json,
          model_selection_json,
          model_route_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_from_json,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          gate_script,
          webhook_token,
          webhook_secret
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${scheduledTaskThreadMode(task)},
          ${task.sendMode},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.modelRoute == null ? null : JSON.stringify(task.modelRoute)},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdFrom === undefined ? null : JSON.stringify(task.createdFrom)},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${task.gateScript ?? null},
          ${webhook.token},
          ${webhook.secret}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = excluded.schedule_json,
          project_id = excluded.project_id,
          -- A first run may bind the thread while this save is in flight, so a save
          -- without a thread keeps any thread but the one it unbinds.
          thread_id = ${nextThreadIdExpr},
          thread_mode = excluded.thread_mode,
          send_mode = COALESCE(${sendMode ?? null}, scheduled_tasks.send_mode),
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          -- Only an explicit route or null changes it; omitted keeps concurrent updates intact.
          model_route_json = CASE
            WHEN ${modelRouteChanged ? 1 : 0} = 1 THEN excluded.model_route_json
            ELSE scheduled_tasks.model_route_json
          END,
          last_run_model_route_json = CASE
            WHEN ${cancelsHold} THEN ${invalidateTimerAndHold}
            ELSE ${invalidateTimerRetry}
          END,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          gate_script = excluded.gate_script,
          updated_at = excluded.updated_at,
          -- Keep a next_run_at that a finishing run moved during this save, unless
          -- another edit changed the schedule or enabled state meanwhile, or this save
          -- cancelled an active scheduled Hold (in which case restore the normal schedule).
          next_run_at = CASE
            WHEN json_extract(excluded.schedule_json, '$.runAt') = scheduled_tasks.consumed_run_at
              THEN NULL
            WHEN ${keptSchedule === null ? 0 : 1} = 1
              AND scheduled_tasks.schedule_json IN (
                excluded.schedule_json,
                ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
              )
              AND scheduled_tasks.enabled = excluded.enabled
            THEN CASE
              WHEN ${cancelsHold} AND ${hasActiveScheduledHold}
              THEN ${restoredNextRunAt}
              ELSE scheduled_tasks.next_run_at
            END
            ELSE excluded.next_run_at
          END,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not save schedule task.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task not found.", { taskId: task.id }),
        ),
      );
    };

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM scheduled_task_runs WHERE task_id = ${id}`),
            Effect.andThen(sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    const markRunning = (
      id: ScheduledTaskId,
      startedAtIso: string,
      strictRouteJson: string | null,
      webhookDeliveryId?: string,
      timerSource?: ScheduledTask,
      consume?: { readonly claim: ConsumeClaim; readonly source: ScheduledTaskRow },
      onceTimer?: ScheduledTask,
    ) =>
      sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            ${
              consume === undefined
                ? sql``
                : sql`
              next_run_at = NULL,
              consumed_run_at = json_extract(schedule_json, '$.runAt'),
              consume_claim_json = ${JSON.stringify(consume.claim)},
            `
            }
            last_run_at = ${startedAtIso},
            last_run_webhook_delivery_id = ${webhookDeliveryId ?? null},
            last_run_status = 'running',
            last_run_error = NULL,
            last_run_model_route_json = ${strictRouteJson},
            last_run_resolved_model_selection_json = NULL,
            last_run_model_route_fallback = 0,
            last_run_model_route_error = NULL,
            last_run_queued = 0,
            pending_outcome_thread_id = NULL,
            pending_outcome_message_id = NULL
        WHERE task_id = ${id} AND consume_claim_json IS NULL
          ${
            onceTimer === undefined
              ? sql``
              : sql`
            AND enabled = 1 AND last_run_status <> 'running'
            AND created_at = ${onceTimer.createdAt} AND updated_at = ${onceTimer.updatedAt}
            AND next_run_at = ${onceTimer.nextRunAt}
          `
          }
          ${
            consume === undefined
              ? sql``
              : sql`
            AND enabled = 1 AND last_run_status <> 'running'
            AND json_extract(schedule_json, '$.type') = 'once'
            AND next_run_at = ${consume.claim.nextRunAt}
            AND created_at = ${consume.source.created_at}
            AND updated_at = ${consume.source.updated_at}
            AND schedule_json = ${consume.source.schedule_json}
          `
          }
          ${
            timerSource === undefined
              ? sql``
              : sql`AND created_at = ${timerSource.createdAt} AND updated_at = ${timerSource.updatedAt}
              AND project_id = ${timerSource.projectId} AND thread_id IS ${timerSource.threadId}
              AND thread_mode = ${scheduledTaskThreadMode(timerSource)}
              AND enabled = 1 AND next_run_at = ${timerSource.nextRunAt}
              AND last_run_status <> 'running'
              AND ${
                timerSource.modelRoute?.strict === true
                  ? sql`json_extract(model_route_json, '$.strict') = 1`
                  : sql`json_extract(model_route_json, '$.strict') IS NULL
                AND EXISTS (
                  SELECT 1 FROM projection_projects
                  WHERE project_id = scheduled_tasks.project_id
                    AND schedule_holder_thread_id = scheduled_tasks.thread_id
                    AND deleted_at IS NULL
                )`
              }
              AND trim(json_extract(model_route_json, '$.role')) = ${timerSource.modelRoute?.role ?? null}
              AND trim(json_extract(model_route_json, '$.class')) IS ${timerSource.modelRoute?.class ?? null}`
          }
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError(
                consume === undefined
                  ? "Schedule task not found."
                  : "The one-time schedule changed or was already claimed. Reload the task and try again.",
                { taskId: id },
              ),
        ),
      );

    const markCompleted = Effect.fn("ScheduledTaskService.markCompleted")(
      function* (input: {
        readonly id: ScheduledTaskId;
        readonly fireKey: string;
        readonly trigger: ScheduledTaskRunTrigger;
        readonly threadId: ThreadId | null;
        readonly completedAtIso: string;
        readonly nextRunAtIso: string | null;
        readonly status: "succeeded" | "failed" | "held";
        readonly error: string | null;
        /** The thread accepted the message but its turn has not taken it yet. */
        readonly queued: boolean;
        readonly startedAtIso: string;
        readonly disable: boolean;
        readonly routeResolution: ScheduledTaskModelRouteResolution;
        readonly pendingOutcome: {
          readonly threadId: ThreadId;
          readonly messageId: MessageId;
        } | null;
        readonly webhookDeliveryId: string | null;
        readonly strictTimerMode?: "require";
        readonly manualRunToken?: string;
        readonly consume?: { readonly token: string; readonly restore: boolean };
      }) {
        const modelRouteJson =
          input.routeResolution.modelRoute === null
            ? null
            : yield* encodeModelRouteJson(input.routeResolution.modelRoute);
        const resolvedModelSelectionJson =
          input.routeResolution.resolvedModelSelection === null
            ? null
            : yield* encodeModelSelectionJson(input.routeResolution.resolvedModelSelection);
        const fallbackInt = input.routeResolution.modelRouteFallback ? 1 : 0;
        const rows = yield* sql`
          UPDATE scheduled_tasks
          SET updated_at = ${input.completedAtIso},
              ${input.disable ? sql`enabled = 0,` : sql``}
              next_run_at = ${input.nextRunAtIso},
              ${
                input.consume === undefined
                  ? sql``
                  : sql`
                consume_claim_json = NULL,
                consumed_run_at = CASE WHEN ${input.consume.restore ? 1 : 0} THEN NULL ELSE consumed_run_at END,
              `
              }
              last_run_status = ${input.status},
              last_run_error = ${input.error},
              last_run_queued = ${input.queued ? 1 : 0},
              last_run_model_route_json = ${modelRouteJson},
              last_run_resolved_model_selection_json = ${resolvedModelSelectionJson},
              last_run_model_route_fallback = ${fallbackInt},
              last_run_model_route_error = ${input.routeResolution.modelRouteError},
              pending_outcome_thread_id = ${input.pendingOutcome?.threadId ?? null},
              pending_outcome_message_id = ${input.pendingOutcome?.messageId ?? null},
              run_count = run_count + ${input.status === "held" ? 0 : 1}
          WHERE task_id = ${input.id}
            AND last_run_status = 'running'
            AND last_run_at = ${input.startedAtIso}
            AND last_run_webhook_delivery_id IS ${input.webhookDeliveryId}
            AND ${
              input.consume === undefined
                ? sql`consume_claim_json IS NULL`
                : sql`json_extract(consume_claim_json, '$.token') = ${input.consume.token}`
            }
            ${
              input.strictTimerMode === "require"
                ? sql`AND json_valid(last_run_model_route_json)
            AND json_extract(last_run_model_route_json, '$._strictTimer.version') = 1`
                : input.manualRunToken !== undefined
                  ? sql`AND json_valid(last_run_model_route_json)
            AND json_extract(last_run_model_route_json, '$.strict') = 1
            AND json_extract(last_run_model_route_json, '$._strictTimer.version') IS NULL
            AND json_extract(last_run_model_route_json, '$._runToken') = ${input.manualRunToken}`
                  : sql``
            }
          RETURNING task_id
        `;
        if (rows.length === 0 || input.status === "held")
          return { written: rows.length > 0, runRowId: null };
        const [inserted] = yield* sql<{ id: number }>`
          INSERT INTO scheduled_task_runs (
            task_id,
            fire_key,
            trigger,
            started_at,
            completed_at,
            status,
            error,
            thread_id,
            model_route_json,
            resolved_model_selection_json,
            model_route_fallback,
            model_route_error
          )
          VALUES (
            ${input.id},
            ${input.fireKey},
            ${input.trigger},
            ${input.startedAtIso},
            ${input.completedAtIso},
            ${input.status},
            ${input.error},
            ${input.threadId},
            ${modelRouteJson},
            ${resolvedModelSelectionJson},
            ${fallbackInt},
            ${input.routeResolution.modelRouteError}
          )
          RETURNING id
        `;
        yield* sql`
          DELETE FROM scheduled_task_runs
          WHERE task_id = ${input.id}
            AND id NOT IN (
              SELECT id FROM scheduled_task_runs
              WHERE task_id = ${input.id}
              ORDER BY started_at DESC, id DESC
              LIMIT ${RUN_HISTORY_RETENTION}
            )
        `;
        return { written: true, runRowId: inserted?.id ?? null };
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            taskError("Could not record schedule task run.", { taskId: input.id, cause }),
          ),
        ),
    );

    const recordRunRow = Effect.fnUntraced(function* (input: {
      readonly taskId: string;
      readonly fireKey: string;
      readonly trigger: ScheduledTaskRunTrigger;
      readonly startedAtIso: string;
      readonly completedAtIso: string;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      readonly threadId: ThreadId | null;
      readonly modelRouteJson: string | null;
      readonly resolvedModelSelectionJson: string | null;
      readonly modelRouteFallback: number;
      readonly modelRouteError: string | null;
    }) {
      const [inserted] = yield* sql<{ id: number }>`
        INSERT INTO scheduled_task_runs (
          task_id,
          fire_key,
          trigger,
          started_at,
          completed_at,
          status,
          error,
          thread_id,
          model_route_json,
          resolved_model_selection_json,
          model_route_fallback,
          model_route_error
        )
        VALUES (
          ${input.taskId},
          ${input.fireKey},
          ${input.trigger},
          ${input.startedAtIso},
          ${input.completedAtIso},
          ${input.status},
          ${input.error},
          ${input.threadId},
          ${input.modelRouteJson},
          ${input.resolvedModelSelectionJson},
          ${input.modelRouteFallback},
          ${input.modelRouteError}
        )
        RETURNING id
      `;
      yield* sql`
        DELETE FROM scheduled_task_runs
        WHERE task_id = ${input.taskId}
          AND id NOT IN (
            SELECT id FROM scheduled_task_runs
            WHERE task_id = ${input.taskId}
            ORDER BY started_at DESC, id DESC
            LIMIT ${RUN_HISTORY_RETENTION}
          )
      `;
      return inserted?.id ?? null;
    });

    // Recover a first binding before releasing an unedited launch. The queued snapshot
    // predates the mode chosen at dispatch, and a later edit may have unbound the thread.
    // A timed run or Run now keys its launch by its start instead of a delivery.
    const recoveredThread = (directRunIds: ReadonlyArray<string>) => sql`
      CASE WHEN last_run_status = 'running' AND thread_id IS NULL AND thread_mode != 'new_thread'
        AND enabled = 1 AND updated_at = last_run_at
      THEN (
        SELECT t.thread_id FROM orchestration_command_receipts r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.aggregate_id
        WHERE (r.command_id = 'scheduled-task:' || scheduled_tasks.task_id
            || ':webhook:' || scheduled_tasks.last_run_webhook_delivery_id
          OR (scheduled_tasks.last_run_webhook_delivery_id IS NULL
            AND r.command_id IN ${sql.in(directRunIds)}))
          AND r.status = 'accepted' AND r.command_type = 'thread.create'
          AND t.project_id = scheduled_tasks.project_id AND t.deleted_at IS NULL
      ) ELSE thread_id END
    `;
    const recoveredWebhookThread = recoveredThread([]);

    // A failure between markRunning and markCompleted must still write a terminal record:
    // runDueTasks skips 'running' rows forever, and the dispatch may already have gone out,
    // so next_run_at must advance. Pending webhook attempts count only with their completion.
    const releaseStuckRun = Effect.fn("ScheduledTaskService.releaseStuckRun")(
      function* (
        task: ScheduledTask,
        startedAtIso: string,
        trigger: ScheduledTaskRunTrigger,
        message: string,
        pendingDeliveryId?: string,
        preserveNextRunAt = false,
      ) {
        const now = yield* localNow;
        const nowIso = iso(now);
        const reread = yield* Effect.result(findTask(task.id));
        if (Result.isSuccess(reread) && reread.success === null) return;
        const source = Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
        const modelRouteJson =
          source.modelRoute == null ? null : yield* encodeModelRouteJson(source.modelRoute);
        const runCommandIds = directRunCommandIds(task.id, DateTime.makeUnsafe(startedAtIso));
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const pendingWebhook =
              pendingDeliveryId === undefined
                ? []
                : yield* sql<{ delivery_id: string }>`
                    SELECT delivery_id FROM scheduled_task_webhook_pending
                    WHERE delivery_id = ${pendingDeliveryId} AND state = 'running'
                  `;
            const hasPendingWebhook = pendingWebhook.length > 0;
            const rowsUpdated = yield* sql<{ task_id: string }>`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = ${message},
                  thread_id = ${recoveredThread(runCommandIds)},
                  next_run_at = CASE
                    WHEN json_extract(schedule_json, '$.runAt') = consumed_run_at THEN NULL
                    ELSE ${
                      preserveNextRunAt
                        ? source.enabled
                          ? source.nextRunAt
                          : null
                        : nextRunAfterRun(
                            { ...source, lastRunAt: startedAtIso },
                            now,
                            trigger === "scheduled" ? source.nextRunAt : null,
                          )
                    } END,
                  updated_at = ${nowIso},
                  run_count = run_count + ${hasPendingWebhook ? 0 : 1}
              WHERE task_id = ${task.id} AND last_run_status = 'running' AND consume_claim_json IS NULL
              RETURNING task_id
            `;
            if (rowsUpdated.length === 0 || hasPendingWebhook) return;
            const fireKey =
              pendingDeliveryId !== undefined
                ? `${task.id}:webhook:${pendingDeliveryId}`
                : `${task.id}:interrupted:${startedAtIso}`;
            yield* recordRunRow({
              status: "failed",
              threadId: null,
              taskId: task.id,
              fireKey,
              trigger,
              startedAtIso,
              completedAtIso: nowIso,
              error: message,
              modelRouteJson,
              resolvedModelSelectionJson: null,
              modelRouteFallback: 0,
              modelRouteError: null,
            });
          }),
        );
        yield* notifyChanged;
      },
      (effect, task, _startedAtIso, _trigger, _message, _pendingDeliveryId, _preserveNextRunAt) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not release stuck schedule task run", {
              taskId: task.id,
              cause,
            }),
          ),
        ),
    );

    // Reads only queued runs (and, for fresh-session tasks, any runs awaiting background work)
    // plus their messages, so the cost per due interval stays bounded regardless of run history.
    const unfinishedOccurrence = Effect.fn("ScheduledTaskService.unfinishedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
      freshSession: boolean,
    ) {
      const { runs: queuedRuns, providerThreads } = freshSession
        ? yield* threadManagement.getThreadRecords(threadId, ["runs", "providerThreads"], {
            runStatuses: ["queued"],
            providerThreadsWithPendingBackgroundTasksOnly: true,
          })
        : {
            ...(yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued"],
            })),
            providerThreads: [],
          };
      const queued = queuedRuns.filter((run) => run.status === "queued");
      // A fresh session leaves the previous one alive, so an occurrence still waiting on its
      // background work would resume beside the next one.
      const awaitingRunIds = new Set(
        freshSession
          ? providerThreads.flatMap((providerThread) =>
              (providerThread.pendingBackgroundTasks ?? []).flatMap((task) =>
                task.runId !== undefined && backgroundWorkHoldsCompletion([task])
                  ? [task.runId]
                  : [],
              ),
            )
          : [],
      );
      const awaiting =
        awaitingRunIds.size === 0
          ? []
          : (yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runIds: [...awaitingRunIds],
            })).runs.filter((run) => awaitingRunIds.has(run.id));
      if (queued.length === 0 && awaiting.length === 0) return null;
      const candidateMessageIds = new Set([...queued, ...awaiting].map((run) => run.userMessageId));
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [...candidateMessageIds],
      });
      const taskMessages = new Map(
        messages
          .filter((message) => message.scheduledTaskId === taskId)
          .map((message) => [message.id, message] as const),
      );
      const occurrences = queued
        .filter((run) => taskMessages.has(run.userMessageId))
        .toSorted((left, right) => left.ordinal - right.ordinal);
      const [firstQueued] = occurrences;
      const message = firstQueued && taskMessages.get(firstQueued.userMessageId);
      return occurrences.some((run) => run.queueHeld === true)
        ? { state: "held" as const }
        : firstQueued !== undefined && message !== undefined
          ? { state: "queued" as const, runId: firstQueued.id, message }
          : awaiting.some((run) => taskMessages.has(run.userMessageId))
            ? { state: "awaiting" as const }
            : null;
    });

    // The run already started the thread, so a failed write only costs the binding.
    // A thread deleted before the binding landed already ran its task cleanup, so apply that
    // cleanup here; a later deletion finds the binding. An unconfirmed lookup keeps the binding.
    const bindThread = Effect.fn("ScheduledTaskService.bindThread")(
      function* (task: ScheduledTask, threadId: ThreadId) {
        yield* sql`
          UPDATE scheduled_tasks SET thread_id = ${threadId}
          WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
            AND project_id = ${task.projectId}
            AND thread_id IS NULL AND thread_mode != 'new_thread'
        `;
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt != null) yield* deleteForThread(threadId);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bind a scheduled task to its first thread.", cause),
      ),
    );

    // A dispatch is recorded once accepted; the turn can still fail, so follow it (from the
    // pending_outcome columns again after a restart). A one-time task whose turn completed at
    // or after its runAt is spent, so it is removed; its thread stays. A paused task always
    // has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
      runRowId: number | null,
    ) {
      const finished = sql`
        UPDATE scheduled_tasks
        SET pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
        WHERE task_id = ${taskId} AND pending_outcome_message_id = ${messageId}
        RETURNING task_id
      `.pipe(Effect.flatMap((rows) => (rows.length > 0 ? notifyChanged : Effect.void)));
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null) return yield* finished;
      const thread = { projectId: shell.projectId, threadId };
      const readMessageRunId = threadManagement
        .getProjectThreadRecords(thread, ["messages"], { messageIds: [messageId] })
        .pipe(
          Effect.map(({ messages }) => messages.find((message) => message.id === messageId)?.runId),
        );
      const clearHeldWarning = (fromContinuation = false) =>
        sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'succeeded', last_run_error = NULL
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_status = 'failed'
            ${fromContinuation ? sql`` : sql`AND last_run_error = ${HELD_OCCURRENCE_ERROR}`}
          RETURNING task_id
        `.pipe(Effect.map((rows) => rows.length > 0));
      const readRunsFrom = (startRunId: RunId) =>
        threadManagement
          .getProjectThreadRecords(thread, ["runs"], { latestRunLimit: 25 })
          .pipe(
            Effect.flatMap(({ runs: recent }) =>
              recent.some((candidate) => candidate.id === startRunId)
                ? Effect.succeed(recent)
                : threadManagement
                    .getProjectThreadRecords(thread, ["runs"])
                    .pipe(Effect.map(({ runs }) => runs)),
            ),
          );
      const isUnsentCancelledRetry = (candidate: OrchestrationV2Run) =>
        candidate.status === "cancelled" &&
        candidate.startedAt === null &&
        (candidate.usageLimitContinuationOfRunId !== undefined ||
          candidate.manualContinuationOfRunId !== undefined);
      const followContinuation = (
        start: OrchestrationV2Run,
        runs: ReadonlyArray<OrchestrationV2Run>,
      ) => {
        const ordered = runs.toSorted((left, right) => left.ordinal - right.ordinal);
        let active = start;
        for (const seen = new Set<RunId>([start.id]); ;) {
          const next = ordered.find(
            (candidate) =>
              !seen.has(candidate.id) &&
              !isUnsentCancelledRetry(candidate) &&
              (candidate.restartContinuationOfRunId === active.id ||
                candidate.usageLimitContinuationOfRunId === active.id ||
                (active.status === "failed" && candidate.manualContinuationOfRunId === active.id)),
          );
          if (next === undefined) return active;
          seen.add(next.id);
          active = next;
        }
      };
      // The task reads as queued while its message waits in a queued run, whichever run that is.
      const markQueued = (queued: boolean) =>
        sql`
          UPDATE scheduled_tasks SET last_run_queued = ${queued ? 1 : 0}
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_queued != ${queued ? 1 : 0}
          RETURNING task_id
        `.pipe(Effect.map((rows) => rows.length > 0));
      // Each wait is bounded, so a message can wait in the queue or a turn for any length of
      // time. A newer run takes over the task row, but this one still settles its own history row.
      // A deleted task ends the watch.
      while (true) {
        const [stillThisRun] = yield* sql`
          SELECT 1 AS present FROM scheduled_tasks
          WHERE task_id = ${taskId} AND (
            (last_run_at = ${startedAtIso} AND pending_outcome_message_id = ${messageId})
            OR EXISTS (
              SELECT 1 FROM scheduled_task_runs WHERE id = ${runRowId} AND task_id = ${taskId}
            )
          )
        `;
        if (stillThisRun === undefined) return;
        const afterSequence = yield* threadManagement.getThreadEventSequence(threadId);
        const messageRunId = yield* readMessageRunId;
        if (messageRunId == null) {
          if (yield* markQueued(false)) yield* notifyChanged;
          return yield* finished;
        }
        const runs = yield* readRunsFrom(messageRunId);
        const baseRun = runs.find((candidate) => candidate.id === messageRunId);
        if (baseRun === undefined) return yield* finished;
        const current = followContinuation(baseRun, runs);
        const runId = current.id;
        const isContinuation = runId !== messageRunId;
        // A declined steer, or one the turn ended without reading, requeues the message as its
        // own run; Send now moves it into the running turn.
        const movedToNewRun = Stream.merge(
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.created",
          }),
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.updated",
          }),
        ).pipe(
          Stream.filter(
            ({ event }) =>
              (event.type === "run.created" || event.type === "run.updated") &&
              event.payload.userMessageId === messageId &&
              event.payload.id !== messageRunId,
          ),
          Stream.runHead,
          Effect.as(null),
        );
        const queued = current.status === "queued";
        // A run that already ended is recorded below in one write, so it never reads as
        // succeeded with Queued cleared in between.
        if (!ThreadManagementService.isTerminalRunStatus(current.status)) {
          const changed = yield* markQueued(queued);
          if ((!queued && (yield* clearHeldWarning(isContinuation))) || changed)
            yield* notifyChanged;
        }
        const run = yield* Effect.raceFirst(
          threadManagement
            .waitForThread({
              ...thread,
              runId,
              timeoutMs: RUN_OUTCOME_WAIT_MS,
              untilStarted: queued,
            })
            .pipe(Effect.map(({ run }) => run)),
          movedToNewRun,
        );
        if (run === null || queued || !ThreadManagementService.isTerminalRunStatus(run.status)) {
          continue;
        }
        if ((yield* readMessageRunId) !== messageRunId) continue;
        if (run.id !== messageRunId && isUnsentCancelledRetry(run)) continue;
        // A message steered into another run's turn is settled only once its delivery is. A
        // late fallback moves it to its own run, which this watch then follows.
        let undelivered = false;
        if (baseRun.userMessageId !== messageId) {
          yield* threadManagement.awaitActiveSteerDelivery(threadId, {
            messageId,
            runId: messageRunId,
          });
          const beforeRead = yield* threadManagement.getThreadEventSequence(threadId);
          // The steer's item stays on the run it was sent to, even after a continuation runs.
          const { turnItems: unread } = yield* threadManagement.getProjectThreadRecords(
            thread,
            ["turnItems"],
            {
              turnItemRunIds: [...new Set([messageRunId, runId, run.id])],
              turnItemTypes: ["user_message"],
              turnItemStatuses: ["pending"],
            },
          );
          // Checked after the read: a requeue that lands during it has already moved the message.
          if ((yield* readMessageRunId) !== messageRunId) continue;
          if (unread.some((item) => item.type === "user_message" && item.messageId === messageId)) {
            const unreadSettled = threadManagement
              .streamStoredEventsFrom({
                threadId,
                afterSequence: beforeRead,
                eventType: "turn-item.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "turn-item.updated" &&
                    event.payload.type === "user_message" &&
                    event.payload.messageId === messageId &&
                    event.payload.status !== "pending",
                ),
                Stream.runHead,
                Effect.as(null),
              );
            // The delivery and checkpoint have settled. Allow the terminal reaction to commit
            // a follow-up without watching an orphaned pending item forever.
            const settled = yield* Effect.raceFirst(movedToNewRun, unreadSettled).pipe(
              Effect.timeoutOption("30 seconds"),
            );
            if (Option.isSome(settled) || (yield* readMessageRunId) !== messageRunId) continue;
            undelivered = true;
          }
        }
        let refused = false;
        if (
          run.status === "completed" &&
          run.rootNodeId !== null &&
          baseRun.userMessageId === messageId &&
          run.userMessageId === messageId
        ) {
          const { turnItems } = yield* threadManagement.getProjectThreadRecords(
            thread,
            ["turnItems"],
            {
              turnItemRunId: run.id,
              turnItemTypes: ["system_notice"],
            },
          );
          if (
            turnItems.some((item) => item.nodeId === run.rootNodeId && isRefusedPromptNotice(item))
          ) {
            const { messages } = yield* threadManagement.getProjectThreadRecords(
              thread,
              ["messages"],
              { messageRunIds: [run.id], messageRoles: ["user"] },
            );
            if (!messages.some((message) => message.id !== messageId)) {
              // The pending watch persists the message id. Both ids share the occurrence fire key.
              const fireKey = messageId.slice("scheduled-task-message:".length);
              const dispatch = yield* orchestrationEvents
                .readByCommandId({ commandId: CommandId.make(`scheduled-task:${fireKey}`) })
                .pipe(
                  Stream.filter(({ event }) => event.threadId === threadId),
                  Stream.runHead,
                );
              if (Option.isSome(dispatch)) {
                // A failed steer can move away, leaving its original assignment only in history.
                // Require positive evidence of the scheduled prompt because history can be pruned.
                const lastPrompt = yield* threadManagement
                  .streamStoredEventsFrom({
                    threadId,
                    afterSequence: dispatch.value.sequence - 1,
                    throughSequence: yield* threadManagement.getThreadEventSequence(threadId),
                    eventType: "message.updated",
                  })
                  .pipe(
                    Stream.filterMap(({ event }) =>
                      event.type === "message.updated" &&
                      event.payload.runId === run.id &&
                      event.payload.role === "user"
                        ? Result.succeed(event.payload.id)
                        : Result.fail(undefined),
                    ),
                    Stream.takeUntil((id) => id !== messageId),
                    Stream.runLast,
                  );
                refused = Option.contains(lastPrompt, messageId);
              }
            }
          }
        }
        if (run.status === "completed" && !undelivered && !refused) {
          // A message steered into another run's turn does not count as its own successful run.
          const succeededAt =
            current.userMessageId === messageId && run.completedAt != null
              ? iso(run.completedAt)
              : null;
          const stamped =
            succeededAt === null
              ? []
              : yield* sql`
                  UPDATE scheduled_tasks
                  SET last_succeeded_at = ${succeededAt}
                  WHERE task_id = ${taskId}
                    AND (last_succeeded_at IS NULL OR last_succeeded_at < ${succeededAt})
                    AND ${
                      runRowId === null
                        ? sql`pending_outcome_message_id = ${messageId}`
                        : sql`EXISTS (
                          SELECT 1 FROM scheduled_task_runs
                          WHERE id = ${runRowId} AND task_id = ${taskId}
                        )`
                    }
                  RETURNING task_id
                `;
          const cleared = yield* clearHeldWarning(isContinuation || run.id !== messageRunId);
          const unqueued = yield* markQueued(false);
          const removed = yield* sql`
            DELETE FROM scheduled_tasks
            WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
              AND pending_outcome_message_id = ${messageId}
              AND last_run_status = 'succeeded' AND next_run_at IS NULL
              AND consumed_run_at IS NOT json_extract(schedule_json, '$.runAt')
              AND json_extract(schedule_json, '$.type') = 'once'
              AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
            RETURNING task_id
          `;
          if (removed.length > 0) {
            yield* sql`DELETE FROM scheduled_task_runs WHERE task_id = ${taskId}`;
          }
          if (stamped.length > 0 || cleared || unqueued || removed.length > 0) yield* notifyChanged;
          return yield* finished;
        }
        // A cancelled queued run never delivered its message, so it fails like any other end.
        // Only the run's failed errors feed latestRootProviderFailure; a long-lived task
        // thread holds tens of thousands of items.
        const { turnItems } = yield* threadManagement.getProjectThreadRecords(
          thread,
          ["turnItems"],
          { turnItemRunId: run.id, turnItemTypes: ["error"], turnItemStatuses: ["failed"] },
        );
        const failure = latestRootProviderFailure(run, turnItems);
        const error = refused
          ? "A hook blocked this prompt, so it was not sent."
          : (failure?.message ??
            (run.status === "completed"
              ? "The turn ended without reading this prompt."
              : UNSUCCESSFUL_RUN_ERRORS[run.status]));
        // Clears Queued in the same write, so no read sees the run as succeeded meanwhile.
        const updated = yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed', last_run_error = ${error}, last_run_queued = 0
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND (last_run_status = 'succeeded'
              OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR})
              ${isContinuation || run.id !== messageRunId ? sql`OR (last_run_status = 'failed' AND last_run_error IS NOT ${error})` : sql``})
          RETURNING task_id
        `;
        if (runRowId !== null || refused) {
          // A resumed watch can identify a refused occurrence by its persisted message id.
          yield* sql`
            UPDATE scheduled_task_runs
            SET status = 'failed', error = ${error}
            WHERE task_id = ${taskId} AND id = COALESCE(${runRowId}, (
              SELECT id FROM scheduled_task_runs
              WHERE task_id = ${taskId} AND started_at = ${startedAtIso}
                AND 'scheduled-task-message:' || fire_key = ${messageId}
              ORDER BY id DESC LIMIT 1
            ))
              AND (status = 'succeeded' OR (status = 'failed' AND (
                error = ${HELD_OCCURRENCE_ERROR}
                ${refused ? sql`OR error IS NOT ${error}` : sql``}
              )))
          `;
        }
        if (updated.length > 0 || (yield* markQueued(false))) yield* notifyChanged;
        // Usage-limit recovery continues the thread in a new run; keep following until it settles.
        if (run.status === "failed" && !undelivered && failure?.class === "usage_limit") {
          const waitFromSequence = yield* threadManagement.getThreadEventSequence(threadId);
          const latestShell = yield* threadManagement.getThreadShell(threadId);
          if (latestShell === null || latestShell.deletedAt !== null) return yield* finished;
          const afterRuns = yield* readRunsFrom(messageRunId);
          const mergedRuns = afterRuns.some((c) => c.id === run.id)
            ? afterRuns
            : [...afterRuns, run];
          if (followContinuation(run, mergedRuns).id !== run.id) continue;
          if (latestExecutedRun(mergedRuns)?.id !== run.id) return yield* finished;
          const chain = usageLimitContinuationChain(run, mergedRuns);
          const chainItems =
            chain.length <= 1
              ? turnItems
              : (yield* threadManagement.getProjectThreadRecords(thread, ["turnItems"], {
                  turnItemRunIds: chain.map((c) => c.id),
                  turnItemTypes: ["error"],
                  turnItemStatuses: ["failed"],
                })).turnItems;
          const resetAt = usageLimitRecoveryResetAt(run, chain, chainItems);
          const armed =
            latestShell.limitRecovery?.runId === run.id &&
            latestShell.limitRecovery.autoResume === true;
          const graceAnchorMs =
            resetAt !== null
              ? Date.parse(resetAt)
              : DateTime.toEpochMillis(run.completedAt ?? run.requestedAt);
          const remainingGraceMs =
            graceAnchorMs + MAX_OVERDUE_ARM_MS - (yield* Clock.currentTimeMillis);
          if (armed || remainingGraceMs >= 0) {
            yield* threadManagement
              .streamStoredEventsFrom({ threadId, afterSequence: waitFromSequence })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "thread.deleted" ||
                    (event.type === "run.created" && event.payload.id !== run.id) ||
                    (event.type === "run.updated" &&
                      event.payload.id !== run.id &&
                      event.payload.status !== "queued"),
                ),
                Stream.runHead,
                Effect.timeoutOption(
                  armed ? RUN_OUTCOME_WAIT_MS : Math.min(RUN_OUTCOME_WAIT_MS, remainingGraceMs + 1),
                ),
              );
            continue;
          }
        }
        return yield* finished;
      }
    });

    const watchRunOutcome = (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
      runRowId: number | null = null,
    ) =>
      recordRunOutcome(taskId, startedAtIso, threadId, messageId, runRowId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record scheduled run outcome", { taskId, cause }),
        ),
        FiberMap.run(outcomeWatches, `${taskId}:${startedAtIso}`),
        Effect.asVoid,
      );

    // Exit 0 passes, exit 1 skips. Other results return a gate error.
    const checkGate = Effect.fn("ScheduledTaskService.checkGate")(function* (
      task: ScheduledTask,
      script: string,
    ) {
      if (Option.isNone(processRunner)) return "Gate scripts cannot run on this server.";
      // A bound run works in its thread's folder, whatever strategy the task saved.
      const thread =
        task.threadId === null
          ? null
          : yield* threadManagement
              .getThreadShell(ThreadId.make(task.threadId))
              .pipe(Effect.orElseSucceed(() => null));
      if (task.threadId !== null && thread === null) {
        return "Could not find the thread for the gate script.";
      }
      const [project] = yield* sql<{ readonly workspace_root: string }>`
        SELECT workspace_root FROM projection_projects
        WHERE project_id = ${thread?.projectId ?? task.projectId} AND deleted_at IS NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      const root = project?.workspace_root;
      const worktreePath =
        thread !== null
          ? thread.worktreePath
          : task.workspaceStrategy.type === "existing_worktree"
            ? task.workspaceStrategy.worktreePath
            : null;
      const cwd = worktreePath ?? root;
      if (cwd === undefined) return "Could not find the project folder for the gate script.";
      const shell = (yield* HostProcess.isWindows) ? "cmd.exe" : "/bin/sh";
      const runIn = (folder: string) =>
        processRunner.value.run({
          command: shell,
          args: [script],
          shell: true,
          cwd: folder,
          timeout: GATE_TIMEOUT,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: 64 * 1024,
          outputMode: "truncate",
        });
      const result = yield* runIn(cwd).pipe(
        // Storage cleanup removes a thread's worktree but keeps its path; only the run recreates it.
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            thread !== null && root !== undefined && root !== cwd
              ? runIn(root)
              : Effect.fail(error),
        }),
        Effect.result,
      );
      if (Result.isFailure(result)) {
        const { failure } = result;
        if (failure._tag === "ProcessReadError" && failure.stream === "exitCode") {
          return "Gate script was ended by a signal or its exit status could not be read.";
        }
        return `Gate script could not run: ${failure.message}`;
      }
      if (result.success.timedOut) return `Gate script timed out after ${GATE_TIMEOUT}.`;
      const { code, stderr, stderrTruncated } = result.success;
      if (code === 0) return "passed";
      if (code === 1) return "skipped";
      const reason = `Gate script exited with code ${code}`;
      if (stderrTruncated) return `${reason} (standard error truncated).`;
      const normalized = NodeUtil.stripVTControlCharacters(stderr)
        .replace(/[\p{Cc}\s]+/gu, " ")
        .trim();
      const start = Math.max(0, normalized.length - 300);
      const detail = normalized
        .slice(splitsSurrogatePair(normalized, start) ? start + 1 : start)
        .trimStart();
      return detail === "" ? `${reason}.` : `${reason}: ${detail}`;
    });

    const finishOccurrence = Effect.fn("ScheduledTaskService.finishOccurrence")(function* (
      task: ScheduledTask,
      occurrence: ReturnType<typeof occurrenceIdentity>,
      startedAtIso: string,
      outcome: {
        readonly threadId: ThreadId | null;
        readonly lastRunError: string | null;
        readonly routeResolution: ScheduledTaskModelRouteResolution;
        readonly moved?: boolean;
        readonly queued?: boolean;
      },
      nextOccurrence?: (task: ScheduledTask, now: DateTime.Zoned) => string | null,
      strictTimerMode?: "require",
      manualRunToken?: string,
      consume?: {
        readonly claim: ConsumeClaim;
        readonly disposition: "delivered" | "restore" | "unverified";
      },
    ) {
      const { fireKey, trigger, messageId, deliveryId } = occurrence;
      const { threadId, routeResolution } = outcome;
      const held =
        consume?.disposition === "restore" && routeResolution.holdReason === "coordinator_hold";
      const lastRunError = held
        ? null
        : consume?.disposition === "unverified"
          ? CONSUME_UNVERIFIED
          : (routeResolution.holdReason ?? outcome.lastRunError);
      const lastRunStatus = held ? "held" : threadId === null ? "failed" : "succeeded";
      const moved = outcome.moved === true;
      const queued = threadId !== null && outcome.queued === true;
      const completedAt = yield* localNow;
      // One transaction, so an edit cannot land between reading the schedule and
      // writing the next run computed from it. The origin is read first: it reads
      // files, and the transaction holds SQLite's writer lock.
      const origin = yield* readWebhookOrigin;
      const record = Effect.gen(function* () {
        const [row] = yield* getRows(task.id);
        const current = row === undefined ? null : yield* decodeRow(row, origin);
        const scheduleSource = current ?? task;
        // An unscheduled run starts a fresh interval, unless an edit during dispatch saved a new slot.
        const keepIntervalSlot =
          trigger === "scheduled" || !isSameSchedule(task.schedule, scheduleSource.schedule);
        const finishedSource = { ...scheduleSource, lastRunAt: startedAtIso };
        // A save that pointed the task at another thread mid-run is not refused by this move.
        const movedOff = moved && scheduleSource.threadId === task.threadId;
        const disable = movedOff || consume?.disposition === "unverified";
        let nextRun = scheduleSource.nextRunAt;
        if (disable || (consume !== undefined && !scheduleSource.enabled)) {
          nextRun = null;
        } else if (
          scheduleSource.schedule.type === "once" &&
          scheduleSource.schedule.runAt === row?.consumed_run_at
        ) {
          // The restored due time lets the timer apply its normal late-run rule.
          nextRun = consume?.disposition === "restore" ? consume.claim.nextRunAt : null;
        } else if (consume === undefined) {
          nextRun =
            nextOccurrence !== undefined
              ? nextOccurrence(finishedSource, completedAt)
              : nextRunAfterRun(
                  finishedSource,
                  completedAt,
                  keepIntervalSlot ? scheduleSource.nextRunAt : null,
                );
        }
        const {
          resolvedModelSelection: _prevResolved,
          modelRouteFallback: _prevFallback,
          modelRouteError: _prevRouteError,
          ...baseScheduleSource
        } = scheduleSource;
        const completed: ScheduledTask = {
          ...baseScheduleSource,
          enabled: scheduleSource.enabled && !disable,
          ...(routeResolution.modelRoute === null
            ? {}
            : {
                resolvedModelSelection: routeResolution.resolvedModelSelection,
                modelRouteFallback: routeResolution.modelRouteFallback,
                modelRouteError: routeResolution.modelRouteError,
              }),
          updatedAt: iso(completedAt),
          lastRunAt: startedAtIso,
          nextRunAt: nextRun,
          lastRunStatus,
          lastRunError,
          lastRunQueued: queued,
          lastRunInProgress: threadId !== null,
          runCount: scheduleSource.runCount + (held ? 0 : 1),
        };
        if (current === null) return { recorded: completed, written: false, runRowId: null };
        // startedAtIso in the guard ensures this writes only to the row this
        // run marked as running — a task deleted mid-run and recreated with
        // the same id (idempotent commandId replay) must not be stamped.
        const completion = markCompleted({
          id: task.id,
          fireKey,
          trigger,
          threadId,
          completedAtIso: completed.updatedAt,
          nextRunAtIso: completed.nextRunAt,
          status: lastRunStatus,
          error: lastRunError,
          queued,
          startedAtIso,
          disable,
          routeResolution,
          pendingOutcome: threadId === null ? null : { threadId, messageId },
          webhookDeliveryId: deliveryId ?? null,
          ...(strictTimerMode === undefined ? {} : { strictTimerMode }),
          ...(manualRunToken === undefined ? {} : { manualRunToken }),
          ...(consume === undefined
            ? {}
            : {
                consume: { token: consume.claim.token, restore: consume.disposition === "restore" },
              }),
        });
        let completionResult: { readonly written: boolean; readonly runRowId: number | null } = {
          written: false,
          runRowId: null,
        };
        if (deliveryId === undefined) completionResult = yield* completion;
        else {
          const pending =
            yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${deliveryId}`;
          if (pending.length === 0) completionResult = yield* completion;
          else {
            const counted =
              yield* sql`UPDATE scheduled_task_webhook_pending SET state = ${threadId !== null ? "completed" : "failed"}
              WHERE delivery_id = ${deliveryId} AND state NOT IN ('completed', 'failed') RETURNING delivery_id`;
            if (counted.length > 0) completionResult = yield* completion;
          }
        }
        // A row recreated mid-run is not this run's, so report what is stored.
        return {
          recorded: completionResult.written ? completed : current,
          written: completionResult.written,
          runRowId: completionResult.runRowId,
        };
      });
      const { recorded, written, runRowId } = yield* sql
        .withTransaction(record)
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError(
                  deliveryId === undefined
                    ? "Could not record schedule task run."
                    : "Could not record webhook completion.",
                  { taskId: task.id, cause },
                ),
          ),
        );
      if (written) yield* notifyChanged;
      return { recorded, written, runRowId };
    });

    const receiptResolution = (
      modelRoute: ScheduledTaskModelRoute | null,
      saved?: ScheduledTask,
    ): ScheduledTaskModelRouteResolution => ({
      modelRoute,
      resolvedModelSelection: saved?.resolvedModelSelection ?? null,
      modelRouteFallback: saved?.modelRouteFallback ?? false,
      modelRouteError: saved?.modelRouteError ?? null,
    });
    const findAcceptedOccurrence = Effect.fn("ScheduledTaskService.findAcceptedOccurrence")(
      function* (
        occurrence: ReturnType<typeof occurrenceIdentity>,
        resolution: ScheduledTaskModelRouteResolution,
      ) {
        const { commandId } = occurrence;
        const receipt = yield* commandReceipts.getByCommandId(commandId);
        if (
          Option.isNone(receipt) ||
          receipt.value.status !== "accepted" ||
          (receipt.value.commandType !== "message.dispatch" &&
            receipt.value.commandType !== "thread.create")
        )
          return null;
        return yield* acceptedOccurrenceOutcome(occurrence, resolution, receipt.value.threadId);
      },
    );
    const acceptedOccurrenceOutcome = Effect.fn("ScheduledTaskService.acceptedOccurrenceOutcome")(
      function* (
        { commandId, messageId }: ReturnType<typeof occurrenceIdentity>,
        resolution: ScheduledTaskModelRouteResolution,
        threadId: ThreadId,
      ) {
        if (resolution.resolvedModelSelection !== null) {
          return { threadId, lastRunError: null, routeResolution: resolution };
        }
        // Scheduled launches carry the initial message in their thread.create command.
        // The receipt remains authoritative if the original run event is no longer readable.
        const run = yield* orchestrationEvents.readByCommandId({ commandId }).pipe(
          Stream.filterMap(({ event }) =>
            event.type === "run.created" && event.payload.userMessageId === messageId
              ? Result.succeed(event.payload)
              : Result.fail(undefined),
          ),
          Stream.runHead,
          Effect.orElseSucceed(() => Option.none()),
        );
        return {
          threadId,
          lastRunError: null,
          routeResolution: {
            ...resolution,
            resolvedModelSelection: Option.isSome(run) ? run.value.modelSelection : null,
          },
        };
      },
    );
    const resolveEffectiveModelRoute = Effect.fn("ScheduledTaskService.resolveEffectiveModelRoute")(
      function* (task: ScheduledTask): Effect.fn.Return<ScheduledTaskModelRoute | null> {
        const route = task.modelRoute ?? null;
        if (route === null || route.strict !== undefined) return route;
        if (route.role !== "orchestrator" || task.threadId === null) return route;
        const settings = yield* serverSettings.getSettings.pipe(Effect.option);
        if (Option.isNone(settings) || !settings.value.scheduledTaskStrictCoordinatorRouting) {
          return route;
        }
        const holder = yield* sql`
          SELECT 1 FROM projection_projects
          WHERE project_id = ${task.projectId}
            AND schedule_holder_thread_id = ${task.threadId}
            AND deleted_at IS NULL
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed(() => []),
        );
        return holder.length > 0 ? { ...route, strict: true } : route;
      },
    );

    const deferHeldOccurrence = Effect.fn("ScheduledTaskService.deferHeldOccurrence")(function* (
      task: ScheduledTask,
      startedAtIso: string,
      trigger: ScheduledTaskRunTrigger,
      routeResolution: ScheduledTaskModelRouteResolution,
      previousHoldAttempts: number,
      guard: {
        readonly runUpdatedAt: string;
        readonly runningRouteJson: string | null;
        readonly priorRow: ScheduledTaskRow | undefined;
      },
      webhook?: {
        readonly deliveryId: string;
        readonly request?: WebhookRequest;
      },
      originSlotAt?: string,
    ) {
      const completedAt = yield* localNow;
      const completedAtIso = iso(completedAt);
      const attempts = previousHoldAttempts + 1;
      const delayMs = coordinatorHoldBackoffMs(attempts);
      const retryAt = DateTime.addDuration(completedAt, delayMs);
      const retryAtIso = iso(retryAt);
      const retryAtMillis = DateTime.toEpochMillis(retryAt);
      const route = routeResolution.modelRoute;
      const heldRouteJson =
        route === null
          ? null
          : yield* encodeHeldRoute({
              ...route,
              _hold: {
                version: 1,
                attempts,
                retryAt: retryAtIso,
                ...(originSlotAt === undefined ? {} : { slotAt: originSlotAt }),
                trigger,
                reason: "coordinator_hold",
              },
            }).pipe(
              Effect.mapError((cause) =>
                taskError("Could not encode held model route.", { taskId: task.id, cause }),
              ),
            );
      const pendingTaskJson =
        webhook !== undefined && webhook.request !== undefined
          ? yield* encodePendingTask(task).pipe(Effect.mapError(dedupeError))
          : null;
      const pendingRequestJson =
        webhook !== undefined && webhook.request !== undefined
          ? yield* encodePendingRequest({
              method: webhook.request.method,
              path: webhook.request.path,
              query: webhook.request.query,
              headers: webhook.request.headers,
              bodyText: webhook.request.bodyText,
              holdAttempts: attempts,
            }).pipe(Effect.mapError(dedupeError))
          : null;
      const origin = yield* readWebhookOrigin;
      const record = Effect.gen(function* () {
        const [row] = yield* getRows(task.id);
        const current = row === undefined ? null : yield* decodeRow(row, origin);
        if (row === undefined || current === null) {
          return { recorded: task, written: false, released: false };
        }
        const currentEffectiveRoute = yield* resolveEffectiveModelRoute(current);
        const stillStrictSameRoute =
          route !== null &&
          currentEffectiveRoute?.strict === true &&
          currentEffectiveRoute.role === route.role &&
          currentEffectiveRoute.class === route.class;
        const scheduledHoldNextRunAt = (() => {
          if (
            trigger !== "scheduled" ||
            current.schedule.type !== "fixed_time" ||
            originSlotAt === undefined
          ) {
            return retryAtIso;
          }
          const slotMillis = Date.parse(originSlotAt);
          if (!Number.isFinite(slotMillis)) return retryAtIso;
          const slotZoned = DateTime.setZone(DateTime.makeUnsafe(slotMillis), completedAt.zone);
          const nextSlot = nextScheduledRunAt(current.schedule, slotZoned);
          if (nextSlot === null || DateTime.toEpochMillis(nextSlot) > retryAtMillis) {
            return retryAtIso;
          }
          if (DateTime.toEpochMillis(nextSlot) > DateTime.toEpochMillis(completedAt)) {
            return iso(nextSlot);
          }
          const currentSlot = currentFixedTimeSlot(current.schedule, completedAt);
          return currentSlot !== null ? iso(currentSlot) : nextRunAt(current, completedAt);
        })();
        const nextRunAtIso =
          webhook !== undefined || current.schedule.type === "webhook" || !current.enabled
            ? null
            : trigger === "manual"
              ? current.nextRunAt
              : scheduledHoldNextRunAt;
        const {
          resolvedModelSelection: _prevResolved,
          modelRouteFallback: _prevFallback,
          modelRouteError: _prevRouteError,
          ...baseScheduleSource
        } = current;
        const heldTask: ScheduledTask = {
          ...baseScheduleSource,
          resolvedModelSelection: null,
          modelRouteFallback: false,
          modelRouteError: routeResolution.modelRouteError,
          updatedAt: completedAtIso,
          lastRunAt: startedAtIso,
          nextRunAt: nextRunAtIso,
          lastRunStatus: "held",
          lastRunError: null,
        };
        const prior = guard.priorRow;
        const updated =
          stillStrictSameRoute && prior !== undefined
            ? yield* sql<{ task_id: string }>`
                UPDATE scheduled_tasks
                SET updated_at = ${completedAtIso},
                    next_run_at = ${nextRunAtIso},
                    last_run_status = 'held',
                    last_run_error = NULL,
                    last_run_model_route_json = ${heldRouteJson},
                    last_run_resolved_model_selection_json = NULL,
                    last_run_model_route_fallback = 0,
                    last_run_model_route_error = ${routeResolution.modelRouteError},
                    pending_outcome_thread_id = NULL,
                    pending_outcome_message_id = NULL
                WHERE task_id = ${task.id}
                  AND created_at = ${task.createdAt}
                  AND last_run_status = 'running'
                  AND last_run_at = ${startedAtIso}
                  ${webhook === undefined ? sql`AND updated_at = ${guard.runUpdatedAt}` : sql``}
                  AND schedule_json = ${prior.schedule_json}
                  AND enabled = ${prior.enabled}
                  AND project_id = ${prior.project_id}
                  AND thread_id IS ${prior.thread_id}
                  AND thread_mode = ${prior.thread_mode}
                  AND next_run_at IS ${prior.next_run_at}
                  AND model_route_json IS ${prior.model_route_json}
                  AND last_run_model_route_json IS ${guard.runningRouteJson}
                RETURNING task_id
              `
            : [];
        if (updated.length === 0) {
          let released = false;
          if (
            row.created_at === task.createdAt &&
            row.last_run_status === "running" &&
            row.last_run_at === startedAtIso
          ) {
            const holdCancelledDuringRun = (() => {
              if (row.last_run_model_route_json === null) return true;
              try {
                const parsed: unknown = JSON.parse(row.last_run_model_route_json);
                if (typeof parsed !== "object" || parsed === null) return true;
                const record = parsed as Record<string, unknown>;
                if (record._holdCancelled === true) return true;
                const hold = record._hold;
                return (
                  typeof hold === "object" &&
                  hold !== null &&
                  (hold as Record<string, unknown>).cancelled === true
                );
              } catch {
                return true;
              }
            })();
            const priorHasActiveHold =
              prior !== undefined &&
              prior.last_run_status === "held" &&
              prior.last_run_model_route_json !== null &&
              Option.isSome(
                decodeHeldRoute(prior.last_run_model_route_json).pipe(
                  Option.filter((decoded) => decoded._hold.cancelled !== true),
                ),
              );
            const priorHoldPreserved =
              priorHasActiveHold &&
              !holdCancelledDuringRun &&
              stillStrictSameRoute &&
              row.schedule_json === prior.schedule_json &&
              row.enabled === prior.enabled &&
              row.project_id === prior.project_id &&
              row.thread_id === prior.thread_id &&
              row.thread_mode === prior.thread_mode &&
              row.next_run_at === prior.next_run_at &&
              row.model_route_json === prior.model_route_json;
            const canRestorePrior =
              prior !== undefined &&
              (prior.last_run_status === "never" ||
                prior.last_run_status === "succeeded" ||
                prior.last_run_status === "failed" ||
                priorHoldPreserved);
            const [latestRun] = canRestorePrior
              ? []
              : yield* sql<ScheduledTaskRunRow>`
                  SELECT
                    id, task_id, fire_key, trigger, started_at, completed_at, status, error,
                    thread_id, model_route_json, resolved_model_selection_json,
                    model_route_fallback, model_route_error
                  FROM scheduled_task_runs
                  WHERE task_id = ${task.id}
                  ORDER BY started_at DESC, id DESC
                  LIMIT 1
                `;
            const restoredStatus = canRestorePrior
              ? prior.last_run_status
              : latestRun !== undefined
                ? latestRun.status
                : current.runCount > 0
                  ? "failed"
                  : "never";
            const restoredAt = canRestorePrior
              ? prior.last_run_at
              : (latestRun?.started_at ?? null);
            const restoredError = canRestorePrior
              ? prior.last_run_error
              : (latestRun?.error ?? null);
            const restoredRouteJson = canRestorePrior
              ? prior.last_run_model_route_json
              : (latestRun?.model_route_json ?? null);
            const restoredResolvedJson = canRestorePrior
              ? prior.last_run_resolved_model_selection_json
              : (latestRun?.resolved_model_selection_json ?? null);
            const restoredFallback = canRestorePrior
              ? prior.last_run_model_route_fallback
              : (latestRun?.model_route_fallback ?? 0);
            const restoredRouteError = canRestorePrior
              ? prior.last_run_model_route_error
              : (latestRun?.model_route_error ?? null);
            const restoredDeliveryId = canRestorePrior
              ? (prior.last_run_webhook_delivery_id ?? null)
              : null;
            const cleared = yield* sql<{ task_id: string }>`
              UPDATE scheduled_tasks
              SET last_run_status = ${restoredStatus},
                  last_run_at = ${restoredAt},
                  last_run_error = ${restoredError},
                  last_run_model_route_json = ${restoredRouteJson},
                  last_run_resolved_model_selection_json = ${restoredResolvedJson},
                  last_run_model_route_fallback = ${restoredFallback},
                  last_run_model_route_error = ${restoredRouteError},
                  last_run_webhook_delivery_id = ${restoredDeliveryId},
                  pending_outcome_thread_id = NULL,
                  pending_outcome_message_id = NULL
              WHERE task_id = ${task.id}
                AND created_at = ${task.createdAt}
                AND last_run_status = 'running'
                AND last_run_at = ${startedAtIso}
              RETURNING task_id
            `;
            released = cleared.length > 0;
          }
          if (webhook !== undefined) {
            yield* sql`
              UPDATE scheduled_task_webhook_pending
              SET state = 'failed'
              WHERE delivery_id = ${webhook.deliveryId}
                AND state NOT IN ('completed', 'failed')
            `;
          }
          const [afterRow] = yield* getRows(task.id);
          const recorded = afterRow === undefined ? current : yield* decodeRow(afterRow, origin);
          return { recorded, written: false, released };
        }
        if (webhook !== undefined) {
          const existingPending = yield* sql`
            SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId}
          `;
          if (existingPending.length > 0) {
            yield* sql`
              UPDATE scheduled_task_webhook_pending
              SET state = 'held',
                  due_at = ${retryAtMillis},
                  request_json = json_set(request_json, '$.holdAttempts', ${attempts})
              WHERE delivery_id = ${webhook.deliveryId}
                AND state NOT IN ('completed', 'failed')
            `;
          } else if (pendingTaskJson !== null && pendingRequestJson !== null) {
            yield* sql`
              INSERT INTO scheduled_task_webhook_pending (
                delivery_id,
                task_id,
                coalesce_key,
                due_at,
                state,
                task_json,
                request_json,
                delivery_ids_json
              )
              VALUES (
                ${webhook.deliveryId},
                ${task.id},
                ${`hold:${webhook.deliveryId}`},
                ${retryAtMillis},
                'held',
                ${pendingTaskJson},
                ${pendingRequestJson},
                json_array(${webhook.deliveryId})
              )
            `;
          }
        }
        return { recorded: heldTask, written: true, released: false };
      });
      const { recorded, written, released } = yield* sql
        .withTransaction(record)
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not record held schedule task run.", { taskId: task.id, cause }),
          ),
        );
      if (written || released) {
        yield* notifyChanged;
        if (webhook !== undefined && written) yield* pendingWebhooks.invalidate;
      }
      return { recorded, written, attempts, retryAtIso };
    });

    const inspectOccurrenceReceipt = Effect.fn("ScheduledTaskService.inspectOccurrenceReceipt")(
      function* (
        occurrence: ReturnType<typeof occurrenceIdentity>,
        route: ScheduledTaskModelRoute | null,
        threadId: ThreadId | null,
        requireResolvedModel = true,
      ) {
        const receipt = yield* commandReceipts
          .getByCommandId(occurrence.commandId)
          .pipe(Effect.result);
        if (Result.isFailure(receipt)) return { status: "unverified" } as const;
        if (Option.isNone(receipt.success)) {
          // The thread receipt store also returns None for a project command with this ID.
          const occupied = yield* sql`
          SELECT 1 FROM orchestration_command_receipts WHERE command_id = ${occurrence.commandId}
        `.pipe(NodeSqliteClient.readOnly, Effect.result);
          return Result.isSuccess(occupied) && occupied.success.length === 0
            ? ({ status: "absent" } as const)
            : ({ status: "unverified" } as const);
        }
        const stored = receipt.success.value;
        const matchesCommand =
          threadId === null
            ? stored.commandType === "thread.create"
            : stored.commandType === "message.dispatch" && stored.threadId === threadId;
        if (stored.status === "rejected" && matchesCommand) {
          return { status: "rejected" } as const;
        }
        if (stored.status !== "accepted" || !matchesCommand)
          return { status: "unverified" } as const;
        const outcome = yield* acceptedOccurrenceOutcome(
          occurrence,
          receiptResolution(route),
          stored.threadId,
        );
        return !requireResolvedModel || outcome.routeResolution.resolvedModelSelection !== null
          ? ({ status: "accepted", outcome } as const)
          : ({ status: "unverified" } as const);
      },
    );
    const reconcileConsumeClaim = Effect.fn("ScheduledTaskService.reconcileConsumeClaim")(
      function* (
        task: ScheduledTask,
        startedAt: DateTime.DateTime,
        claim: ConsumeClaim,
        routeResolution: ScheduledTaskModelRouteResolution,
        failure: string,
        absenceIsUndelivered = true,
      ) {
        const occurrence = occurrenceIdentity(task.id, startedAt, "manual", undefined, claim.token);
        const receipt = yield* inspectOccurrenceReceipt(
          occurrence,
          routeResolution.modelRoute,
          claim.threadId,
          false,
        );
        if (receipt.status === "accepted") {
          const completed = yield* finishOccurrence(
            task,
            occurrence,
            iso(startedAt),
            receipt.outcome,
            undefined,
            undefined,
            undefined,
            { claim, disposition: "delivered" },
          );
          if (completed.written) {
            if (
              claim.threadId === null &&
              task.threadId === null &&
              scheduledTaskThreadMode(task) !== "new_thread"
            ) {
              const shell = yield* threadManagement
                .getThreadShell(receipt.outcome.threadId)
                .pipe(Effect.option);
              if (
                Option.isSome(shell) &&
                shell.value?.projectId === task.projectId &&
                shell.value.deletedAt == null
              ) {
                yield* bindThread(task, receipt.outcome.threadId);
              }
            }
            yield* watchRunOutcome(
              task.id,
              iso(startedAt),
              receipt.outcome.threadId,
              occurrence.messageId,
              completed.runRowId,
            );
          }
          return { task: completed.recorded, threadId: receipt.outcome.threadId };
        }
        const unverified =
          receipt.status === "unverified" || (receipt.status === "absent" && !absenceIsUndelivered);
        const completed = yield* finishOccurrence(
          task,
          occurrence,
          iso(startedAt),
          {
            threadId: null,
            lastRunError: unverified ? CONSUME_UNVERIFIED : failure,
            routeResolution,
          },
          undefined,
          undefined,
          undefined,
          { claim, disposition: unverified ? "unverified" : "restore" },
        );
        return { task: completed.recorded, threadId: null };
      },
    );

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly request?: WebhookRequest | undefined;
        readonly disposition: Ref.Ref<"pending" | "dispatched" | "reconcile" | "deferred">;
      },
      scheduledSlot?: { readonly at: DateTime.DateTime; readonly useHoldTimer: boolean },
      timerRetry?: StrictTimerRetry,
      manualHoldRetryAt?: string,
      consumeNextRunAt?: string,
    ) {
      const slot = scheduledSlot?.at;
      const useHoldTimer = scheduledSlot?.useHoldTimer === true;
      // Read before reserving: nothing between the reservation and its release may fail.
      const now = yield* localNow;
      const startedAt = timerRetry?.startedAt ?? now;
      const startedAtIso = iso(startedAt);
      let reconcileOnError = false;
      let stampedTimer = timerRetry !== undefined;
      let manualRunToken: string | null = null;
      let consumeDispatchStarted = false;
      let claimed:
        | { task: ScheduledTask; claim: ConsumeClaim; route: ScheduledTaskModelRoute | null }
        | undefined;
      let preserveManualHoldNextRunAt = manualHoldRetryAt !== undefined;
      const reconcile = Effect.fnUntraced(function* (
        active: ScheduledTask,
        occurrence: ReturnType<typeof occurrenceIdentity>,
        resolution: ScheduledTaskModelRouteResolution,
      ) {
        reconcileOnError = true;
        if (webhook !== undefined) yield* Ref.set(webhook.disposition, "reconcile");
        const accepted = yield* findAcceptedOccurrence(occurrence, resolution);
        if (accepted === null) {
          reconcileOnError = false;
          if (webhook !== undefined) yield* Ref.set(webhook.disposition, "pending");
        } else if (active.threadId === null && scheduledTaskThreadMode(active) !== "new_thread") {
          yield* bindThread(active, accepted.threadId);
        }
        return accepted;
      });
      let persistedWebhook = false;
      const run = Effect.gen(function* () {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        // Keep the exact row snapshot decoded into `active` so validation and CAS share one baseline.
        const found = yield* findTaskWithRow(task.id);
        if (found === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return {
            task,
            threadId: null,
            dispatchFailed: false,
            held: false,
            deferredHold: false,
          };
        }
        const { task: active, row: priorRow } = found;
        if (priorRow.consume_claim_json !== null)
          return yield* taskError("Schedule task is already running.", { taskId: active.id });
        if (
          consumeNextRunAt !== undefined &&
          (!active.enabled ||
            active.schedule.type !== "once" ||
            active.nextRunAt !== consumeNextRunAt ||
            task.createdAt !== active.createdAt)
        ) {
          return yield* taskError(
            "Only an enabled one-time schedule with the expected next run can be consumed.",
            { taskId: active.id },
          );
        }
        const consumeClaim: ConsumeClaim | undefined =
          consumeNextRunAt === undefined
            ? undefined
            : {
                token: yield* random.uuidV4(),
                nextRunAt: consumeNextRunAt,
                threadId: active.threadId,
              };
        const pendingMessageId = priorRow.pending_outcome_message_id;
        if (
          webhook !== undefined &&
          (yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId} AND state = 'completed'`.pipe(
            NodeSqliteClient.readOnly,
          )).length > 0
        )
          return {
            task: { ...active, lastRunStatus: "succeeded" as const },
            threadId: null,
            dispatchFailed: false,
            held: false,
            deferredHold: false,
          };
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        if (
          trigger === "scheduled" &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(now) ||
            // The clock can step back after the poll picked a later slot for a missed one.
            (slot !== undefined && DateTime.toEpochMillis(slot) > DateTime.toEpochMillis(now)))
        ) {
          return {
            task: active,
            threadId: null,
            dispatchFailed: false,
            held: false,
            deferredHold: false,
          };
        }
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        const checksQueuedRun =
          trigger === "scheduled" &&
          timerRetry === undefined &&
          active.schedule.type !== "once" &&
          active.threadId !== null;
        if (checksQueuedRun && active.threadId !== null) {
          const threadId = ThreadId.make(active.threadId);
          // A promoted message has left the queue. Check delivery first so a declined steer
          // that moves back to the queue is covered by the lookup below.
          if (
            pendingMessageId !== null &&
            scheduledTaskEffectiveSendMode(active) === "auto" &&
            (yield* threadManagement.hasUnreadSteer(threadId, pendingMessageId).pipe(
              Effect.mapError((cause) =>
                taskError("Could not check scheduled steer delivery.", {
                  taskId: active.id,
                  cause,
                }),
              ),
            ))
          ) {
            yield* rescheduleMissedRun(active, startedAt, "previous steer still unread");
            return {
              task: active,
              threadId: null,
              dispatchFailed: false,
              held: false,
              deferredHold: false,
            };
          }
          const occurrence = yield* unfinishedOccurrence(
            active.id,
            threadId,
            scheduledTaskThreadMode(active) === "fresh_session",
          ).pipe(Effect.orElseSucceed(() => null));
          if (occurrence !== null) {
            const promotes =
              occurrence.state === "queued" &&
              scheduledTaskThreadMode(active) === "continue" &&
              active.sendMode === "auto" &&
              !isSlashCommand(occurrence.message);
            // A pause or edit during the lookup wins over promoting the waiting copy.
            if (promotes && (yield* findTask(active.id))?.updatedAt !== active.updatedAt) {
              return {
                task: active,
                threadId: null,
                dispatchFailed: false,
                held: false,
                deferredHold: false,
              };
            }
            // A steering task sends the waiting copy now instead of adding a second one.
            const steered =
              promotes &&
              (yield* threadManagement
                .steerQueuedRun({
                  threadId,
                  commandId: CommandId.make(
                    `scheduled-task-steer-queued:${occurrence.runId}:${startedAtIso}`,
                  ),
                  queuedRunId: occurrence.runId,
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("Could not steer queued scheduled task", {
                      taskId: active.id,
                      queuedRunId: occurrence.runId,
                      reason: error._tag,
                    }).pipe(Effect.as(false)),
                  ),
                ));
            yield* rescheduleMissedRun(
              active,
              startedAt,
              steered
                ? "previous occurrence steered into the running turn"
                : occurrence.state === "awaiting"
                  ? "previous occurrence still awaiting background work"
                  : "previous occurrence still queued",
              occurrence.state === "held" ? HELD_OCCURRENCE_ERROR : undefined,
            );
            return {
              task: active,
              threadId: null,
              dispatchFailed: false,
              held: false,
              deferredHold: false,
            };
          }
        }
        // A pending window can replay after dispatch committed but completion failed.
        // Reconcile the original occurrence even if the task was edited or paused since then.
        let savedWebhook = NO_MODEL_ROUTE_RESOLUTION;
        if (
          webhook !== undefined &&
          priorRow.last_run_webhook_delivery_id === webhook.deliveryId &&
          priorRow.last_run_model_route_json !== null
        ) {
          const route = yield* decodeModelRouteJson(priorRow.last_run_model_route_json);
          savedWebhook = receiptResolution(route, active);
          const previousStart = active.lastRunAt;
          if (
            route.strict === true &&
            active.lastRunStatus === "running" &&
            previousStart !== null
          ) {
            const started = DateTime.make(previousStart);
            if (Option.isSome(started)) {
              const handled = yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const original = occurrenceIdentity(
                    active.id,
                    started.value,
                    "webhook",
                    webhook.deliveryId,
                  );
                  const accepted = yield* reconcile(active, original, savedWebhook);
                  if (accepted === null) return null;
                  const { recorded, written, runRowId } = yield* finishOccurrence(
                    active,
                    original,
                    previousStart,
                    accepted,
                  );
                  if (written)
                    yield* watchRunOutcome(
                      active.id,
                      previousStart,
                      accepted.threadId,
                      original.messageId,
                      runRowId,
                    );
                  return {
                    task: recorded,
                    threadId: accepted.threadId,
                    dispatchFailed: false,
                    held: false,
                    deferredHold: false,
                  };
                }),
              );
              if (handled !== null) return handled;
            }
          }
        }
        // Run now and webhook deliveries are explicit requests, so only timed runs check first.
        const checksGate =
          trigger === "scheduled" && timerRetry === undefined && active.gateScript !== undefined;
        if (checksGate && active.gateScript !== undefined) {
          const once = active.schedule.type === "once" ? active.schedule : null;
          const retryDeadline =
            once === null ? null : Date.parse(once.runAt) + GATE_RETRY_WINDOW_MS;
          const gate = yield* checkGate(active, active.gateScript);
          if (gate !== "passed") {
            // A clock step back during the gate must not offer the skipped slot again.
            const checkedAt = DateTime.max(startedAt, yield* localNow);
            const retryAt = DateTime.addDuration(checkedAt, GATE_RETRY_DELAY);
            const gateError = gate === "skipped" ? undefined : gate;
            yield* rescheduleMissedRun(
              active,
              checkedAt,
              gateError === undefined ? "gate script did not pass" : "gate script failed",
              gateError,
              gateError !== undefined &&
                retryDeadline !== null &&
                DateTime.toEpochMillis(retryAt) <= retryDeadline
                ? iso(retryAt)
                : undefined,
            );
            return {
              task: active,
              threadId: null,
              dispatchFailed: false,
              held: false,
              deferredHold: false,
            };
          }
        }
        // A pause or edit while the checks above awaited wins; the next poll reads the saved task.
        if (checksQueuedRun || checksGate) {
          const [freshRow] = yield* getRows(active.id).pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<ScheduledTaskRow>),
          );
          if (
            freshRow === undefined ||
            priorRow === undefined ||
            freshRow.updated_at !== priorRow.updated_at ||
            freshRow.schedule_json !== priorRow.schedule_json ||
            freshRow.enabled !== priorRow.enabled ||
            freshRow.next_run_at !== priorRow.next_run_at ||
            freshRow.model_route_json !== priorRow.model_route_json ||
            freshRow.last_run_model_route_json !== priorRow.last_run_model_route_json
          ) {
            return {
              task: active,
              threadId: null,
              dispatchFailed: false,
              held: false,
              deferredHold: false,
            };
          }
        }
        // Reject queued deliveries after pause, same-id recreation or trigger changes.
        if (webhook !== undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : webhookPolicyBlock !== undefined
                  ? webhookPolicyBlock
                  : !active.enabled
                    ? "The task was paused before this delivery ran."
                    : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }

        const priorHold =
          priorRow?.last_run_status === "held" && priorRow.last_run_model_route_json !== null
            ? Option.match(decodeHeldRoute(priorRow.last_run_model_route_json), {
                onNone: () => null,
                onSome: (decoded) => decoded._hold,
              })
            : null;
        const candidateScheduledHold =
          trigger === "scheduled" &&
          timerRetry === undefined &&
          priorHold !== null &&
          priorHold.cancelled !== true &&
          priorHold.trigger !== "manual" &&
          priorHold.retryAt === active.nextRunAt
            ? priorHold
            : null;
        const activeScheduledHold =
          candidateScheduledHold !== null &&
          active.nextRunAt !== null &&
          (!useHoldTimer ||
            timerScheduleStillEligible({
              schedule: active.schedule,
              dueAt: active.nextRunAt,
              slotAt: candidateScheduledHold.slotAt ?? active.nextRunAt,
              holdRetryAt: candidateScheduledHold.retryAt,
              now,
            }))
            ? candidateScheduledHold
            : null;
        const activeManualHold =
          trigger === "manual" &&
          priorHold !== null &&
          priorHold.cancelled !== true &&
          priorHold.trigger === "manual" &&
          (manualHoldRetryAt === undefined || priorHold.retryAt === manualHoldRetryAt)
            ? priorHold
            : null;
        if (activeManualHold !== null) preserveManualHoldNextRunAt = true;
        if (
          manualHoldRetryAt !== undefined &&
          (activeManualHold === null ||
            (active.enabled &&
              active.nextRunAt !== null &&
              Date.parse(active.nextRunAt) <= DateTime.toEpochMillis(now)))
        ) {
          return {
            task: active,
            threadId: null,
            dispatchFailed: false,
            held: false,
            deferredHold: false,
          };
        }
        if (
          useHoldTimer &&
          trigger === "scheduled" &&
          timerRetry === undefined &&
          slot !== undefined &&
          active.nextRunAt !== null &&
          !timerScheduleStillEligible({
            schedule: active.schedule,
            dueAt: active.nextRunAt,
            slotAt: activeScheduledHold?.slotAt ?? iso(slot),
            holdRetryAt: activeScheduledHold === null ? undefined : active.nextRunAt,
            now,
          })
        ) {
          return {
            task: active,
            threadId: null,
            dispatchFailed: false,
            held: false,
            deferredHold: false,
          };
        }
        const pendingHoldAttempts =
          webhook === undefined
            ? 0
            : yield* sql<{ hold_attempts: number | null }>`
                SELECT CAST(json_extract(request_json, '$.holdAttempts') AS INTEGER) AS hold_attempts
                FROM scheduled_task_webhook_pending
                WHERE delivery_id = ${webhook.deliveryId}
              `.pipe(
                NodeSqliteClient.readOnly,
                Effect.map((rows) => {
                  const value = rows[0]?.hold_attempts;
                  return typeof value === "number" && value >= 1 ? value : 0;
                }),
                Effect.orElseSucceed(() => 0),
              );
        const previousHoldAttempts =
          webhook !== undefined
            ? pendingHoldAttempts
            : timerRetry !== undefined
              ? (timerRetry.attempt.holdAttempts ?? 0)
              : trigger === "scheduled"
                ? (activeScheduledHold?.attempts ?? 0)
                : (activeManualHold?.attempts ?? 0);

        const effectiveModelRoute = yield* resolveEffectiveModelRoute(active);
        const strictRoute = effectiveModelRoute?.strict === true ? effectiveModelRoute : null;
        if (
          timerRetry !== undefined &&
          (strictRoute === null ||
            !timerStillEligible(active, strictRoute, timerRetry.attempt, now, effectiveModelRoute))
        )
          return {
            task: active,
            threadId: null,
            dispatchFailed: false,
            held: false,
            deferredHold: false,
          };
        const occurrence = occurrenceIdentity(
          active.id,
          startedAt,
          trigger,
          webhook?.deliveryId,
          consumeClaim?.token,
        );
        const { fireKey, commandId, messageId } = occurrence;
        if (strictRoute !== null) {
          const [previous] = yield* sql<{
            thread_id: ThreadId | null;
          }>`
            SELECT thread_id FROM scheduled_task_runs
            WHERE task_id = ${active.id} AND fire_key = ${fireKey}
              ${trigger === "webhook" ? sql`AND thread_id IS NOT NULL` : sql``}
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly);
          if (previous !== undefined) {
            return {
              task: active,
              threadId: previous.thread_id,
              dispatchFailed: false,
              deferredHold: false,
            };
          }
        }
        const initialTimer =
          strictRoute !== null &&
          trigger === "scheduled" &&
          slot !== undefined &&
          active.nextRunAt !== null &&
          timerRetry === undefined
            ? ({
                version: 1,
                state: "initial",
                dueAt: active.nextRunAt,
                slotAt: activeScheduledHold?.slotAt ?? iso(slot),
                ...(activeScheduledHold === null
                  ? {}
                  : {
                      holdRetryAt: active.nextRunAt,
                      holdAttempts: activeScheduledHold.attempts,
                    }),
                projectId: active.projectId,
                threadId: active.threadId,
                schedule: active.schedule,
              } satisfies TimerAttempt)
            : null;
        const runToken =
          strictRoute !== null && trigger === "manual" ? yield* random.uuidV4() : null;
        const strictRouteJson =
          strictRoute === null
            ? null
            : initialTimer !== null
              ? yield* encodeTimerRoute({ ...strictRoute, _strictTimer: initialTimer })
              : runToken !== null
                ? yield* encodeManualRunRoute({ ...strictRoute, _runToken: runToken })
                : yield* encodeModelRouteJson(strictRoute);
        let usedTimerRoute: string | null = null;
        if (timerRetry !== undefined && strictRoute !== null) {
          usedTimerRoute = yield* encodeTimerRoute({
            ...strictRoute,
            _strictTimer: { ...timerRetry.attempt, state: "used" },
          });
          const claimed = yield* sql`
            UPDATE scheduled_tasks
            SET last_run_model_route_json = ${usedTimerRoute}, updated_at = ${iso(now)}
            WHERE task_id = ${active.id} AND last_run_status = 'running'
              AND last_run_at = ${startedAtIso} AND last_run_model_route_json = ${timerRetry.storedRoute}
            RETURNING task_id
          `;
          if (claimed.length === 0)
            return {
              task: active,
              threadId: null,
              dispatchFailed: false,
              held: false,
              deferredHold: false,
            };
        } else if (initialTimer !== null) {
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* markRunning(active.id, startedAtIso, strictRouteJson, undefined, active);
              stampedTimer = true;
            }),
          );
        } else if (consumeClaim !== undefined) {
          yield* Effect.uninterruptible(
            markRunning(
              active.id,
              startedAtIso,
              effectiveModelRoute === null
                ? null
                : yield* encodeModelRouteJson(effectiveModelRoute),
              undefined,
              undefined,
              { claim: consumeClaim, source: priorRow },
            ).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  claimed = { task: active, claim: consumeClaim, route: effectiveModelRoute };
                }),
              ),
            ),
          );
        } else if (webhook === undefined) {
          yield* markRunning(
            active.id,
            startedAtIso,
            strictRouteJson,
            undefined,
            undefined,
            undefined,
            trigger === "scheduled" && active.schedule.type === "once" ? active : undefined,
          );
          manualRunToken = runToken;
        } else
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const [currentRow] = yield* getRows(active.id);
                if (currentRow === undefined) {
                  return yield* new WebhookDeliverySkipped({
                    reason: "The task was deleted before this delivery ran.",
                  });
                }
                const currentSchedule = yield* decodeScheduleJson(currentRow.schedule_json);
                const skipReason =
                  currentRow.created_at !== task.createdAt
                    ? "The task was replaced before this delivery ran."
                    : currentSchedule.type !== "webhook"
                      ? "The task's trigger changed before this delivery ran."
                      : webhookPolicyBlock !== undefined
                        ? webhookPolicyBlock
                        : currentRow.enabled !== 1
                          ? "The task was paused before this delivery ran."
                          : null;
                if (skipReason !== null) {
                  return yield* new WebhookDeliverySkipped({ reason: skipReason });
                }
                yield* markRunning(active.id, startedAtIso, strictRouteJson, webhook.deliveryId);
                // Recovery must distinguish this delivery from other windows waiting on the same task.
                const pending =
                  yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running'
                  WHERE delivery_id = ${webhook.deliveryId} RETURNING delivery_id`;
                persistedWebhook = pending.length > 0;
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                isWebhookDeliverySkipped(cause)
                  ? cause
                  : taskError("Could not start webhook run.", { taskId: task.id, cause }),
              ),
            );

        // Logged once the run is recorded: a poll during a slow gate finds the same slot again.
        if (
          trigger === "scheduled" &&
          slot !== undefined &&
          Option.isSome(parsedNextRunAt) &&
          DateTime.toEpochMillis(slot) !== DateTime.toEpochMillis(parsedNextRunAt.value)
        ) {
          yield* Effect.logInfo("Skipping schedule task run", {
            taskId: active.id,
            reason: "missed",
            missedRunAt: active.nextRunAt,
            rescheduledTo: iso(slot),
          });
        }
        yield* notifyChanged;

        const prompt = webhook?.prompt ?? active.prompt;
        const threadMode = scheduledTaskThreadMode(active);
        const complete = Effect.fnUntraced(function* (outcome: {
          readonly threadId: ThreadId | null;
          readonly lastRunError: string | null;
          readonly routeResolution: ScheduledTaskModelRouteResolution;
          readonly moved?: boolean;
          readonly queued?: boolean;
        }) {
          const { threadId } = outcome;
          if (strictRoute !== null && (threadId !== null || trigger === "manual")) {
            reconcileOnError = true;
          }
          if (webhook !== undefined && threadId !== null) {
            yield* Ref.set(webhook.disposition, strictRoute === null ? "dispatched" : "reconcile");
          }
          const { recorded, written, runRowId } = yield* finishOccurrence(
            active,
            occurrence,
            startedAtIso,
            outcome,
            timerRetry !== undefined
              ? (task, now) => nextRunAfterTimerRecovery(task, now, timerRetry.attempt.dueAt)
              : preserveManualHoldNextRunAt
                ? (task) => (task.enabled ? task.nextRunAt : null)
                : undefined,
            undefined,
            undefined,
            consumeClaim === undefined
              ? undefined
              : {
                  claim: consumeClaim,
                  disposition: threadId === null ? "restore" : "delivered",
                },
          );
          if (written && threadId !== null) {
            yield* watchRunOutcome(active.id, startedAtIso, threadId, messageId, runRowId);
          }
          return {
            task: recorded,
            threadId,
            dispatchFailed: threadId === null,
            dispatchError: outcome.routeResolution.holdReason ?? null,
            deferredHold: false,
          };
        });
        if (strictRoute !== null && timerRetry === undefined && consumeClaim === undefined) {
          const recovered = yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const accepted = yield* reconcile(
                active,
                occurrence,
                persistedWebhook ? savedWebhook : receiptResolution(strictRoute),
              );
              return accepted === null ? null : yield* complete(accepted);
            }),
          );
          if (recovered !== null) return recovered;
        }
        const routeResolution: ScheduledTaskModelRouteResolution =
          effectiveModelRoute === null
            ? NO_MODEL_ROUTE_RESOLUTION
            : yield* resolveScheduledTaskModelRoute({
                taskId: active.id,
                fireKey,
                projectId: active.projectId,
                threadId: active.threadId,
                modelRoute: effectiveModelRoute,
              }).pipe(
                Effect.provideService(ServerSettings.ServerSettingsService, serverSettings),
                Effect.provideService(ProviderRegistry.ProviderRegistry, providerRegistry),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              );
        if (timerRetry !== undefined && usedTimerRoute !== null && strictRoute !== null) {
          const receipt = yield* inspectOccurrenceReceipt(
            occurrence,
            strictRoute,
            timerRetry.attempt.threadId,
          );
          if (receipt.status === "accepted") return yield* complete(receipt.outcome);
          const [row] = yield* getRows(active.id);
          const stored = row === undefined ? null : yield* decodeRow(row);
          const storedEffectiveRoute =
            stored === null ? null : yield* resolveEffectiveModelRoute(stored);
          const eligible =
            stored !== null &&
            timerStillEligible(
              stored,
              strictRoute,
              timerRetry.attempt,
              yield* localNow,
              storedEffectiveRoute,
            ) &&
            row?.last_run_model_route_json === usedTimerRoute;
          if (!eligible || receipt.status !== "absent") {
            return yield* complete({
              threadId: null,
              lastRunError:
                receipt.status === "absent" ? TIMER_RECOVERY_CHANGED : TIMER_RECOVERY_UNVERIFIED,
              routeResolution: { ...NO_MODEL_ROUTE_RESOLUTION, modelRoute: strictRoute },
            });
          }
        }
        if (routeResolution.holdReason === "coordinator_hold" && consumeClaim === undefined) {
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              if (webhook !== undefined) yield* Ref.set(webhook.disposition, "deferred");
              const runUpdatedAt = timerRetry !== undefined ? iso(now) : startedAtIso;
              const runningRouteJson = usedTimerRoute ?? strictRouteJson;
              const originSlotAt =
                timerRetry?.attempt.slotAt ??
                activeScheduledHold?.slotAt ??
                (trigger === "scheduled" && slot !== undefined ? iso(slot) : undefined);
              const { recorded, written, attempts, retryAtIso } = yield* deferHeldOccurrence(
                active,
                startedAtIso,
                trigger,
                routeResolution,
                previousHoldAttempts,
                { runUpdatedAt, runningRouteJson, priorRow },
                webhook === undefined
                  ? undefined
                  : {
                      deliveryId: webhook.deliveryId,
                      ...(webhook.request === undefined ? {} : { request: webhook.request }),
                    },
                originSlotAt,
              );
              if (!written) {
                if (webhook !== undefined) yield* Ref.set(webhook.disposition, "pending");
                return {
                  task: recorded,
                  threadId: null,
                  dispatchFailed: webhook !== undefined,
                  held: false,
                  deferredHold: false,
                };
              }
              yield* Effect.logWarning("Scheduled task held by coordinator router", {
                taskId: active.id,
                fireKey,
                role: effectiveModelRoute?.role,
                class: effectiveModelRoute?.class,
                holdReason: routeResolution.holdReason,
                attempts,
                retryAt: retryAtIso,
              });
              return {
                task: recorded,
                threadId: null,
                dispatchFailed: false,
                held: true,
                deferredHold: true,
              };
            }),
          );
        }
        if (routeResolution.holdReason !== undefined) {
          return yield* Effect.uninterruptible(
            complete({
              threadId: null,
              lastRunError: null,
              routeResolution,
            }),
          );
        }
        if (routeResolution.modelRouteFallback) {
          yield* Effect.logWarning("Scheduled task model route failed; falling back to default", {
            taskId: active.id,
            fireKey,
            role: active.modelRoute?.role,
            class: active.modelRoute?.class,
            error: routeResolution.modelRouteError,
          });
        }

        if (webhook !== undefined && persistedWebhook) {
          // Replay reports what this delivery was sent with, even after the task is edited.
          const { modelRoute, resolvedModelSelection, modelRouteFallback, modelRouteError } =
            routeResolution;
          const modelRouteJson =
            modelRoute === null
              ? null
              : yield* encodeModelRouteJson(modelRoute).pipe(
                  Effect.mapError((cause) =>
                    taskError("Failed to encode the webhook run's model route.", cause),
                  ),
                );
          const resolvedModelSelectionJson =
            resolvedModelSelection === null
              ? null
              : yield* encodeModelSelectionJson(resolvedModelSelection).pipe(
                  Effect.mapError((cause) =>
                    taskError("Failed to encode the webhook run's model.", cause),
                  ),
                );
          yield* sql`
            UPDATE scheduled_tasks SET last_run_model_route_json = ${modelRouteJson},
              last_run_resolved_model_selection_json = ${resolvedModelSelectionJson},
              last_run_model_route_fallback = ${modelRouteFallback ? 1 : 0},
              last_run_model_route_error = ${modelRouteError}
            WHERE task_id = ${active.id} AND last_run_webhook_delivery_id = ${webhook.deliveryId}
              AND last_run_status = 'running' AND last_run_at = ${startedAtIso}
          `.pipe(
            Effect.mapError((cause) =>
              taskError("Failed to record the webhook run's model route.", cause),
            ),
          );
        }

        const boundThreadId = active.threadId === null ? null : ThreadId.make(active.threadId);
        // The orchestrator queues a steer-or-start prompt that would not join the running turn as is.
        const boundMode = scheduledTaskEffectiveSendMode(active);

        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          retries: number,
        ): Effect.Effect<
          Effect.Success<ReturnType<typeof threadManagement.sendToThread>>,
          Effect.Error<ReturnType<typeof threadManagement.sendToThread>> | StrictRouteProjectChanged
        > =>
          threadManagement
            .sendToThread({
              projectId,
              commandId,
              threadId,
              messageId,
              scheduledTaskId: active.id,
              text: prompt,
              attachments: [],
              mode: boundMode,
              ...(routeResolution.resolvedModelSelection === null
                ? {}
                : {
                    modelSelection: routeResolution.resolvedModelSelection,
                    preserveThreadModelSelection: true as const,
                  }),
              ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
              createdBy: active.createdBy,
              creationSource: active.creationSource,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementThreadNotFoundError: (error) =>
                  retries === 0
                    ? Effect.fail(error)
                    : threadManagement.getThreadShell(threadId).pipe(
                        Effect.orElseSucceed(() => null),
                        Effect.flatMap(
                          Effect.fnUntraced(function* (shell) {
                            if (shell === null || shell.projectId === projectId)
                              return yield* error;
                            if (strictRoute !== null) return yield* new StrictRouteProjectChanged();
                            return yield* sendBound(threadId, shell.projectId, retries - 1);
                          }),
                        ),
                      ),
              }),
            );

        const dispatch = Effect.gen(function* () {
          if (boundThreadId === null) {
            return yield* resolveWorkspaceStrategy(active.projectId, active.workspaceStrategy).pipe(
              Effect.flatMap((workspaceStrategy) =>
                threadLaunch.launch({
                  commandId,
                  projectId: active.projectId,
                  title: active.title,
                  titleRenamed: true,
                  // Create the thread with the schedule's own selection; a resolved route applies to this turn only.
                  modelSelection: active.modelSelection,
                  runtimeMode: active.runtimeMode,
                  interactionMode: active.interactionMode,
                  workspaceStrategy,
                  initialMessage: {
                    messageId,
                    scheduledTaskId: active.id,
                    text: prompt,
                    attachments: [],
                    ...(routeResolution.resolvedModelSelection === null
                      ? {}
                      : {
                          modelSelection: routeResolution.resolvedModelSelection,
                          preserveThreadModelSelection: true as const,
                        }),
                  },
                  createdBy: active.createdBy,
                  creationSource: active.creationSource,
                }),
              ),
              Effect.map((launched) => launched.threadId),
              Effect.tap((threadId) =>
                threadMode === "new_thread" ? Effect.void : bindThread(active, threadId),
              ),
              Effect.map((threadId) => ({ threadId, queued: false })),
            );
          }
          // Without a resolved route, a bound run follows the thread's current provider.
          const sent = yield* sendBound(boundThreadId, active.projectId, 2);
          return { threadId: boundThreadId, queued: sent.delivery === "queued" };
        });
        if (consumeClaim !== undefined) {
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              consumeDispatchStarted = true;
              const result = yield* Effect.exit(restore(dispatch));
              if (Exit.isSuccess(result))
                return yield* complete({ ...result.value, lastRunError: null, routeResolution });
              const recovered = yield* reconcileConsumeClaim(
                active,
                startedAt,
                consumeClaim,
                routeResolution,
                dispatchErrorMessage(result.cause),
                // A cancelled caller can lose its reply while the orchestrator still commits.
                !Cause.hasInterrupts(result.cause),
              );
              return {
                ...recovered,
                dispatchFailed: recovered.threadId === null,
                deferredHold: false,
              };
            }),
          );
        }
        if (strictRoute === null) {
          const dispatched = yield* Effect.exit(dispatch);
          // A lost reply can hide a committed command. Check on the writer so a reader
          // failure cannot strand an immediate delivery's replay key without a retry window.
          const [receipt] =
            webhook !== undefined && Exit.isFailure(dispatched)
              ? yield* sql<{ aggregate_id: ThreadId }>`
                  SELECT aggregate_id FROM orchestration_command_receipts
                  WHERE command_id = ${commandId} AND status = 'accepted'
                `.pipe(Effect.onError(() => Ref.set(webhook.disposition, "dispatched")))
              : [];
          const result: typeof dispatched =
            receipt === undefined
              ? dispatched
              : Exit.succeed({ threadId: receipt.aggregate_id, queued: false });
          // Completion replaces the running marker needed to recover a missing first binding.
          if (
            webhook !== undefined &&
            receipt !== undefined &&
            boundThreadId === null &&
            threadMode !== "new_thread"
          ) {
            yield* Ref.set(webhook.disposition, "dispatched");
            yield* sql`UPDATE scheduled_tasks SET thread_id = ${recoveredWebhookThread}
              WHERE task_id = ${task.id} AND thread_id IS NULL
                AND last_run_webhook_delivery_id = ${webhook.deliveryId}`;
          }
          return yield* complete({
            threadId: Exit.isSuccess(result) ? result.value.threadId : null,
            queued: Exit.isSuccess(result) && result.value.queued,
            lastRunError: Exit.isSuccess(result) ? null : dispatchErrorMessage(result.cause),
            routeResolution,
            moved: Exit.isFailure(result) && threadMovedAway(result.cause),
          });
        }
        // Receipt reconciliation and bookkeeping must survive losing the dispatch reply.
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const result = yield* Effect.exit(restore(dispatch));
            if (Exit.isSuccess(result)) {
              return yield* complete({
                threadId: result.value.threadId,
                queued: result.value.queued,
                lastRunError: null,
                routeResolution,
              });
            }
            if (stampedTimer) {
              const receipt = yield* inspectOccurrenceReceipt(
                occurrence,
                strictRoute,
                active.threadId,
              );
              if (receipt.status === "accepted") {
                if (active.threadId === null && threadMode !== "new_thread") {
                  yield* bindThread(active, receipt.outcome.threadId);
                }
                return yield* complete(receipt.outcome);
              }
              if (
                receipt.status === "unverified" ||
                (receipt.status === "rejected" && Cause.hasInterruptsOnly(result.cause))
              ) {
                return yield* complete({
                  threadId: null,
                  lastRunError: TIMER_RECOVERY_UNVERIFIED,
                  routeResolution: { ...NO_MODEL_ROUTE_RESOLUTION, modelRoute: strictRoute },
                });
              }
              if (Cause.hasInterruptsOnly(result.cause) || cutOffByShutdown(result.cause))
                return yield* Effect.failCause(result.cause);
            } else {
              const accepted = yield* reconcile(
                active,
                occurrence,
                persistedWebhook ? routeResolution : receiptResolution(strictRoute),
              );
              if (accepted !== null) return yield* complete(accepted);
              // Shutdown leaves the window running, so startup recovery decides its outcome.
              if (persistedWebhook && Cause.hasInterruptsOnly(result.cause)) {
                if (webhook !== undefined) yield* Ref.set(webhook.disposition, "reconcile");
                return yield* Effect.failCause(result.cause);
              }
            }
            const error = Cause.findErrorOption(result.cause);
            if (Option.isSome(error) && isStrictRouteProjectChanged(error.value)) {
              return yield* complete({
                threadId: null,
                lastRunError: null,
                routeResolution: modelRouteHold(strictRoute, "target_unverifiable"),
              });
            }
            return yield* complete({
              threadId: null,
              lastRunError: dispatchErrorMessage(result.cause),
              routeResolution,
              moved: threadMovedAway(result.cause),
            });
          }),
        );
      }).pipe(
        Effect.onError((cause) =>
          claimed !== undefined
            ? reconcileConsumeClaim(
                claimed.task,
                startedAt,
                claimed.claim,
                { ...NO_MODEL_ROUTE_RESOLUTION, modelRoute: claimed.route },
                errorMessage(cause),
                !consumeDispatchStarted,
              ).pipe(Effect.asVoid, Effect.tapError(Effect.logWarning), Effect.ignore)
            : consumeNextRunAt !== undefined
              ? Effect.void
              : stampedTimer
                ? resumeTimerOnPoll(task.id, startedAtIso)
                : reconcileOnError
                  ? manualRunToken !== null
                    ? resumeManualOnPoll(task.id, startedAtIso, manualRunToken)
                    : Effect.void
                  : // Shutdown leaves timed runs and persisted webhook windows running, so startup can
                    // recover their receipts and any missing first thread binding, as after a crash.
                    // A timed run interrupted by anything else is released below.
                    (trigger === "scheduled" && cutOffByShutdown(cause)) ||
                      (persistedWebhook && Cause.hasInterruptsOnly(cause))
                    ? Effect.void
                    : releaseStuckRun(
                        task,
                        startedAtIso,
                        trigger,
                        errorMessage(cause),
                        webhook?.deliveryId,
                        preserveManualHoldNextRunAt,
                      ),
        ),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      return yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          const next = new Set(active);
          next.add(task.id);
          return [true, next] as const;
        }),
        (reserved) =>
          reserved
            ? run
            : trigger !== "scheduled" && manualHoldRetryAt === undefined
              ? Effect.fail(taskError("Schedule task is already running.", { taskId: task.id }))
              : Effect.succeed({
                  task,
                  threadId: null,
                  dispatchFailed: false,
                  held: false,
                  deferredHold: false,
                }),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
    });

    const recoverInterruptedTimer = Effect.fn("ScheduledTaskService.recoverInterruptedTimer")(
      function* (id: ScheduledTaskId, pending: PendingRunRecovery) {
        const [row] = yield* getRows(id);
        if (
          row === undefined ||
          row.last_run_status !== "running" ||
          row.last_run_at === null ||
          row.last_run_model_route_json === null ||
          row.last_run_at !== pending.startedAt
        )
          return true;
        const startedAt = DateTime.make(row.last_run_at);
        if (Option.isNone(startedAt)) return true;
        if (pending.trigger === "manual") {
          const route = decodeManualRecoveryRoute(row, pending);
          if (route === null) return true;
          const task = yield* decodeRow(row);
          const occurrence = occurrenceIdentity(id, startedAt.value, "manual");
          // A manual run must never consume a due-but-unfired scheduled occurrence.
          const nextOccurrence = (source: ScheduledTask) =>
            source.enabled ? source.nextRunAt : null;
          const accepted = yield* findAcceptedOccurrence(occurrence, receiptResolution(route));
          if (accepted !== null) {
            const { written, runRowId } = yield* finishOccurrence(
              task,
              occurrence,
              row.last_run_at,
              accepted,
              nextOccurrence,
              undefined,
              pending.runToken,
            );
            if (written) {
              yield* watchRunOutcome(
                id,
                row.last_run_at,
                accepted.threadId,
                occurrence.messageId,
                runRowId,
              );
            }
            return true;
          }
          yield* finishOccurrence(
            task,
            occurrence,
            row.last_run_at,
            {
              threadId: null,
              lastRunError: TIMER_RECOVERY_UNVERIFIED,
              routeResolution: { ...NO_MODEL_ROUTE_RESOLUTION, modelRoute: route },
            },
            nextOccurrence,
            undefined,
            pending.runToken,
          );
          return true;
        }
        const stored = decodeTimerRoute(row.last_run_model_route_json);
        if (Option.isNone(stored)) return true;
        const { _strictTimer: attempt, ...route } = stored.value;
        const task = yield* decodeRow(row);
        const now = yield* localNow;
        const occurrence = occurrenceIdentity(id, startedAt.value, "scheduled");
        const nextOccurrence = (task: ScheduledTask, now: DateTime.Zoned) =>
          nextRunAfterTimerRecovery(task, now, attempt.dueAt);
        const receipt = yield* inspectOccurrenceReceipt(occurrence, route, attempt.threadId);
        if (receipt.status === "accepted") {
          const { threadId } = receipt.outcome;
          if (task.threadId === null && scheduledTaskThreadMode(task) !== "new_thread") {
            yield* bindThread(task, threadId);
          }
          const { written, runRowId } = yield* finishOccurrence(
            task,
            occurrence,
            row.last_run_at,
            receipt.outcome,
            nextOccurrence,
            "require",
          );
          if (written)
            yield* watchRunOutcome(id, row.last_run_at, threadId, occurrence.messageId, runRowId);
          return true;
        }
        const effectiveTaskRoute = yield* resolveEffectiveModelRoute(task);
        let problem =
          receipt.status === "unverified" || receipt.status === "rejected"
            ? TIMER_RECOVERY_UNVERIFIED
            : attempt.state === "used"
              ? TIMER_RECOVERY_INTERRUPTED
              : attempt.state === "invalidated" ||
                  !timerStillEligible(task, route, attempt, now, effectiveTaskRoute)
                ? TIMER_RECOVERY_CHANGED
                : null;
        if (problem === null && task.threadId !== null) {
          const holder = yield* threadManagement.getThreadShell(task.threadId).pipe(Effect.result);
          if (
            Result.isFailure(holder) ||
            holder.success === null ||
            holder.success.projectId !== attempt.projectId ||
            holder.success.archivedAt !== null ||
            holder.success.deletedAt !== null
          ) {
            problem = TIMER_RECOVERY_CHANGED;
          } else if (task.schedule.type !== "once") {
            const unfinished = yield* unfinishedOccurrence(
              id,
              task.threadId,
              scheduledTaskThreadMode(task) === "fresh_session",
            ).pipe(Effect.result);
            if (Result.isFailure(unfinished) || unfinished.success !== null)
              problem = TIMER_RECOVERY_CHANGED;
          }
        }
        if (problem !== null) {
          yield* finishOccurrence(
            task,
            occurrence,
            row.last_run_at,
            {
              threadId: null,
              lastRunError: problem,
              routeResolution: { ...NO_MODEL_ROUTE_RESOLUTION, modelRoute: route },
            },
            nextOccurrence,
            "require",
          );
          return true;
        }
        yield* runTask(task, "scheduled", undefined, undefined, {
          attempt,
          startedAt: startedAt.value,
          storedRoute: row.last_run_model_route_json,
        });
        const [current] = yield* getRows(id);
        return current?.last_run_status !== "running" || current.last_run_at !== row.last_run_at;
      },
    );

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = "missed",
      runError?: string,
      gateRetryAt?: string,
    ) {
      const next = gateRetryAt ?? nextRunAt(task, now, task.nextRunAt);
      yield* Effect.logInfo("Skipping schedule task run", {
        taskId: task.id,
        reason,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
            ${
              runError === undefined
                ? sql``
                : sql`, last_run_status = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN 'failed' ELSE last_run_status END,
                  last_run_error = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN ${runError} ELSE last_run_error END`
            }
        WHERE task_id = ${task.id}
          AND next_run_at IS ${task.nextRunAt}
          AND last_run_at IS ${task.lastRunAt}
          AND updated_at = ${task.updatedAt}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
        ),
      );
      if (updated.length > 0) yield* notifyChanged;
    });

    const slotCorrections = makeSlotCorrections();
    // Saved slots are instants, so a zone change leaves them at the old zone's time of day,
    // and a clock that was ahead leaves them further away than the schedule allows.
    const correctSlots = Effect.fn("ScheduledTaskService.correctSlots")(function* (
      now: DateTime.Zoned,
    ) {
      const rows = yield* sql<{
        readonly task_id: string;
        readonly schedule_json: string;
        readonly next_run_at: string;
        readonly last_run_at: string | null;
        readonly saved_at: string;
      }>`
        SELECT task_id, schedule_json, next_run_at, last_run_at,
          -- A run that ends after the clock is put back still counted from its start.
          MAX(updated_at, COALESCE(last_run_at, updated_at)) AS saved_at
        FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
          -- A held run is due at its retry time, which is not one of the schedule's slots.
          AND NOT (
            last_run_status = 'held' AND json_valid(last_run_model_route_json)
            AND json_extract(last_run_model_route_json, '$._hold.retryAt') IS next_run_at
          )
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of rows) {
        const schedule = yield* Effect.option(decodeScheduleJson(row.schedule_json));
        const saved = DateTime.make(row.next_run_at);
        if (Option.isNone(schedule) || Option.isNone(saved)) continue;
        const savedAt = Option.getOrUndefined(DateTime.make(row.saved_at));
        const slot =
          slotCorrections.correct(
            row.task_id,
            schedule.value,
            saved.value,
            now,
            savedAt,
            row.last_run_at === null
              ? undefined
              : Option.getOrUndefined(DateTime.make(row.last_run_at)),
          ) ?? rezonedFixedTimeSlot(schedule.value, saved.value, now);
        if (slot === null) continue;
        yield* sql`
          UPDATE scheduled_tasks SET next_run_at = ${iso(slot)}, updated_at = ${iso(now)}
          WHERE task_id = ${row.task_id} AND next_run_at = ${row.next_run_at}
            AND schedule_json = ${row.schedule_json} AND last_run_status <> 'running'
        `;
        yield* notifyChanged;
      }
    });
    // Unset until the first poll, which also covers a zone change while the server was off.
    const slotsZone = yield* Ref.make<string | null>(null);

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks", { attributes: routineSpan })(
      function* () {
        yield* Effect.forEach(
          Array.from((yield* Ref.get(interruptedTimers)).entries()),
          ([id, pending]) =>
            Effect.acquireUseRelease(
              Ref.modify(recoveringTimers, (active) =>
                active.has(id)
                  ? ([false, active] as const)
                  : ([true, new Set(active).add(id)] as const),
              ),
              (reserved) =>
                reserved
                  ? recoverInterruptedTimer(id, pending).pipe(
                      Effect.catch((cause) =>
                        Effect.logWarning("Could not reconcile scheduled dispatch", {
                          taskId: id,
                          cause,
                        }).pipe(Effect.as(false)),
                      ),
                      Effect.flatMap((finished) =>
                        finished
                          ? Ref.update(interruptedTimers, (entries) => {
                              if (entries.get(id) !== pending) return entries;
                              const next = new Map(entries);
                              next.delete(id);
                              return next;
                            })
                          : Effect.void,
                      ),
                    )
                  : Effect.void,
              (reserved) =>
                reserved
                  ? Ref.update(recoveringTimers, (active) => {
                      const next = new Set(active);
                      next.delete(id);
                      return next;
                    })
                  : Effect.void,
            ).pipe(
              // Not awaited: a recovered dispatch that hangs must not hold the scheduler
              // permit and block unrelated due timers. recoveringTimers keeps each task to one recovery.
              Effect.forkIn(pending.trigger === "manual" ? serviceScope : timedRuns, {
                startImmediately: true,
              }),
            ),
          { discard: true },
        );
        const nowMs = yield* Clock.currentTimeMillis;
        const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), DateTime.zoneMakeLocal());
        const zone = DateTime.zoneToString(now.zone);
        const clock = slotCorrections.observe(nowMs);
        const previousZone = yield* Ref.get(slotsZone);
        // Until the time catches up, a run started while the clock was ahead can still save its
        // slot. That write ends the idle hint, so quiet polls skip the read.
        if (
          previousZone !== zone ||
          clock.returned ||
          (clock.behind && !(yield* dueTasks.isIdle(nowMs)))
        ) {
          yield* correctSlots(now).pipe(
            Effect.mapError((cause) =>
              taskError("Could not correct the next run of schedule tasks.", { cause }),
            ),
          );
          yield* Ref.set(slotsZone, zone);
          // Lists carry the zone's name, also when no slot moved.
          if (previousZone !== null && previousZone !== zone) yield* notifyChanged;
        }
        if (yield* dueTasks.isIdle(nowMs)) return;
        const readVersion = yield* dueTasks.version;
        const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(due_at) AS next_run_at FROM (
          SELECT next_run_at AS due_at FROM scheduled_tasks
          WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
          UNION ALL
          SELECT json_extract(last_run_model_route_json, '$._hold.retryAt') AS due_at
          FROM scheduled_tasks
          WHERE last_run_status = 'held'
            AND json_valid(last_run_model_route_json)
            AND json_extract(last_run_model_route_json, '$._hold.version') = 1
            AND json_extract(last_run_model_route_json, '$._hold.trigger') = 'manual'
            AND COALESCE(json_extract(last_run_model_route_json, '$._hold.cancelled'), 0) != 1
            AND json_extract(last_run_model_route_json, '$._hold.retryAt') IS NOT NULL
        )
      `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        // Compare as text like listDueTasks: expanded years (`+011533-…`) sort first but parse far ahead.
        const nextRunAt = next?.next_run_at ?? null;
        if (nextRunAt === null || nextRunAt > iso(now)) {
          const nextDueAt =
            nextRunAt === null
              ? Option.some(Infinity)
              : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
          if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
            yield* dueTasks.record(readVersion, nextDueAt.value, nowMs);
          }
          return;
        }
        const tasks = yield* listDueTasks(now).pipe(
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        const settings = yield* serverSettings.getSettings.pipe(Effect.option);
        const strictCoordinatorRouting =
          Option.isSome(settings) && settings.value.scheduledTaskStrictCoordinatorRouting;
        const heldTaskIds = strictCoordinatorRouting
          ? tasks.filter((task) => task.lastRunStatus === "held").map((task) => task.id)
          : [];
        const heldRoutesById = new Map<string, string>();
        if (heldTaskIds.length > 0) {
          const heldRows = yield* sql<{
            task_id: string;
            last_run_model_route_json: string | null;
          }>`
            SELECT task_id, last_run_model_route_json FROM scheduled_tasks
            WHERE task_id IN ${sql.in(heldTaskIds)} AND last_run_status = 'held'
              AND last_run_model_route_json IS NOT NULL
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
          );
          for (const heldRow of heldRows) {
            if (heldRow.last_run_model_route_json !== null) {
              heldRoutesById.set(heldRow.task_id, heldRow.last_run_model_route_json);
            }
          }
        }
        const manualHoldRows = yield* sql<ScheduledTaskRow>`
          SELECT * FROM scheduled_tasks
          WHERE last_run_status = 'held'
            AND json_valid(last_run_model_route_json)
            AND json_extract(last_run_model_route_json, '$._hold.version') = 1
            AND json_extract(last_run_model_route_json, '$._hold.trigger') = 'manual'
            AND COALESCE(json_extract(last_run_model_route_json, '$._hold.cancelled'), 0) != 1
            AND json_extract(last_run_model_route_json, '$._hold.retryAt') <= ${iso(now)}
          ORDER BY json_extract(last_run_model_route_json, '$._hold.retryAt') ASC, task_id ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        const due = tasks.flatMap((task) =>
          task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
        );
        const dueTaskIds = new Set(due.map(({ task }) => task.id));
        const manualHolds: Array<{
          readonly task: ScheduledTask;
          readonly retryAt: string;
        }> = [];
        for (const row of manualHoldRows) {
          if (dueTaskIds.has(ScheduledTaskId.make(row.task_id))) continue;
          if (row.last_run_model_route_json === null) continue;
          const decodedHold = decodeHeldRoute(row.last_run_model_route_json);
          if (Option.isNone(decodedHold) || decodedHold.value._hold.cancelled === true) continue;
          const decoded = yield* Effect.result(decodeRow(row));
          if (Result.isSuccess(decoded)) {
            manualHolds.push({
              task: decoded.success,
              retryAt: decodedHold.value._hold.retryAt,
            });
          }
        }
        yield* Effect.forEach(
          due,
          ({ task, dueAt }) =>
            Effect.gen(function* () {
              const heldJson = heldRoutesById.get(task.id);
              const hold =
                heldJson === undefined
                  ? null
                  : Option.getOrNull(
                      decodeHeldRoute(heldJson).pipe(Option.map((route) => route._hold)),
                    );
              const hasActiveHold = hold !== null && hold.cancelled !== true;
              const useHoldTimer =
                strictCoordinatorRouting &&
                (hasActiveHold || (yield* resolveEffectiveModelRoute(task))?.strict === true);
              let slot: DateTime.DateTime | null;
              if (useHoldTimer) {
                const resolved = resolveScheduledTimerSlot({
                  schedule: task.schedule,
                  dueAt: DateTime.setZone(dueAt, now.zone),
                  now,
                  hold,
                });
                if (resolved.kind === "not_due") return;
                slot = resolved.kind === "run" ? resolved.slot : null;
              } else {
                // A missed slot does not skip a later one the server is back in time for.
                slot = isMissedFixedTimeRun(task.schedule, dueAt, now)
                  ? currentFixedTimeSlot(task.schedule, now)
                  : dueAt;
              }
              return yield* slot === null
                ? rescheduleMissedRun(
                    task,
                    now,
                    "missed",
                    "Missed a scheduled run because the server was not running at that time.",
                  )
                : runTask(task, "scheduled", undefined, { at: slot, useHoldTimer });
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
              // Not awaited: a dispatch that never returns would hold the scheduler's
              // permit and stop every other task. activeRuns keeps a task to one run.
              Effect.forkIn(timedRuns, { startImmediately: true }),
            ),
          { discard: true },
        );
        yield* Effect.forEach(
          manualHolds,
          ({ task, retryAt }) =>
            runTask(task, "manual", undefined, undefined, undefined, retryAt).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
              Effect.forkIn(serviceScope, { startImmediately: true }),
            ),
          { discard: true },
        );
      },
    );

    // Recover crash-left running rows that the due-task filter would otherwise skip forever.
    yield* Effect.gen(function* () {
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const now = yield* localNow;
      const nowIso = iso(now);
      const interruptedError = "Run was interrupted by a server restart.";
      yield* Effect.forEach(
        stuck,
        (row) =>
          Effect.gen(function* () {
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isFailure(decoded)) {
              yield* Effect.logWarning(
                "Recovering undecodable schedule task row without rescheduling",
                { taskId: row.task_id, cause: decoded.failure },
              );
            }
            if (row.consume_claim_json !== null) {
              const claim = decodeConsumeClaim(row.consume_claim_json);
              const startedAt =
                row.last_run_at === null ? Option.none() : DateTime.make(row.last_run_at);
              if (Result.isSuccess(decoded) && Option.isSome(claim) && Option.isSome(startedAt)) {
                const route = yield* decodeModelRouteJson(row.last_run_model_route_json).pipe(
                  Effect.option,
                );
                yield* reconcileConsumeClaim(
                  decoded.success,
                  startedAt.value,
                  claim.value,
                  { ...NO_MODEL_ROUTE_RESOLUTION, modelRoute: Option.getOrNull(route) },
                  interruptedError,
                );
              } else {
                yield* sql`
                  UPDATE scheduled_tasks
                  SET enabled = 0, next_run_at = NULL, consume_claim_json = NULL,
                      last_run_status = 'failed', last_run_error = ${CONSUME_UNVERIFIED}
                  WHERE task_id = ${row.task_id} AND consume_claim_json = ${row.consume_claim_json}
                `;
              }
              return;
            }
            if (
              Result.isSuccess(decoded) &&
              row.last_run_model_route_json !== null &&
              row.last_run_at !== null
            ) {
              const task = decoded.success;
              const route = yield* decodeModelRouteJson(row.last_run_model_route_json).pipe(
                Effect.option,
              );
              const startedAt = DateTime.make(row.last_run_at);
              if (
                Option.isSome(startedAt) &&
                Option.isSome(decodeTimerRoute(row.last_run_model_route_json))
              ) {
                yield* resumeTimerOnPoll(task.id, row.last_run_at);
                return;
              }
              if (Option.isSome(route) && route.value.strict === true && Option.isSome(startedAt)) {
                const deliveryId = row.last_run_webhook_delivery_id ?? undefined;
                const triggers: readonly ScheduledTaskRunTrigger[] =
                  deliveryId === undefined ? ["scheduled", "manual"] : ["webhook"];
                for (const trigger of triggers) {
                  const occurrence = occurrenceIdentity(
                    task.id,
                    startedAt.value,
                    trigger,
                    deliveryId,
                  );
                  const accepted = yield* findAcceptedOccurrence(
                    occurrence,
                    receiptResolution(route.value, deliveryId === undefined ? undefined : task),
                  );
                  if (accepted === null) continue;
                  if (task.threadId === null && scheduledTaskThreadMode(task) !== "new_thread") {
                    yield* bindThread(task, accepted.threadId);
                  }
                  yield* finishOccurrence(
                    task,
                    occurrence,
                    row.last_run_at,
                    accepted,
                    (source, now) =>
                      nextRunAfterInterruptedRun(
                        source,
                        now,
                        trigger === "scheduled" ? source.nextRunAt : null,
                      ),
                  );
                  return;
                }
              }
            }
            const consumed =
              row.consumed_run_at !== null &&
              Result.isSuccess(decoded) &&
              decoded.success.schedule.type === "once" &&
              decoded.success.schedule.runAt === row.consumed_run_at;
            let recoveredSchedule: {
              readonly nextRunAt: string | null;
              readonly retry: boolean;
              readonly runCommandIds: ReadonlyArray<string>;
            } | null = null;
            if (consumed) {
              const startedAt =
                row.last_run_at === null ? Option.none() : DateTime.make(row.last_run_at);
              recoveredSchedule = {
                nextRunAt: null,
                retry: false,
                runCommandIds: Option.isSome(startedAt)
                  ? directRunCommandIds(decoded.success.id, startedAt.value)
                  : [],
              };
            } else if (Result.isSuccess(decoded)) {
              const task = decoded.success;
              const startedAt =
                task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
              // A clock step back across the interrupted slot must not hide it from the receipt check.
              const recoveryTime = Option.isSome(startedAt)
                ? DateTime.max(DateTime.setZone(startedAt.value, now.zone), now)
                : now;
              const slot = task.enabled ? currentFixedTimeSlot(task.schedule, recoveryTime) : null;
              const scheduledNext =
                task.nextRunAt === null ? Option.none() : DateTime.make(task.nextRunAt);
              const next = nextRunAfterInterruptedRun(task, now);
              const hasIntervalSlot =
                task.enabled && task.schedule.type === "interval" && Option.isSome(scheduledNext);
              // A one-time run, a still-due fixed-time slot inside its grace period, or an interval
              // run that was due when it started (not a Run now ahead of it) commits its dispatch
              // with an accepted receipt; without one, run it again.
              const retryAt =
                next === null && task.enabled && task.schedule.type === "once"
                  ? DateTime.make(task.schedule.runAt)
                  : slot !== null &&
                      Option.isSome(startedAt) &&
                      DateTime.toEpochMillis(startedAt.value) >= DateTime.toEpochMillis(slot) &&
                      Option.isSome(scheduledNext) &&
                      DateTime.toEpochMillis(scheduledNext.value) <= DateTime.toEpochMillis(slot)
                    ? Option.some(slot)
                    : hasIntervalSlot &&
                        Option.isSome(startedAt) &&
                        DateTime.toEpochMillis(scheduledNext.value) <=
                          DateTime.toEpochMillis(startedAt.value)
                      ? scheduledNext
                      : Option.none();
              const runCommandIds = Option.isSome(startedAt)
                ? directRunCommandIds(task.id, startedAt.value)
                : [];
              // An edit during dispatch can move the interval slot into the future. Its receipt
              // still determines cadence even though that slot cannot be retried.
              const accepted =
                (Option.isSome(retryAt) || hasIntervalSlot) &&
                Option.isSome(startedAt) &&
                (yield* sql<{ readonly command_id: string }>`
                  SELECT command_id FROM orchestration_command_receipts
                  WHERE status = 'accepted' AND command_id IN ${sql.in(runCommandIds)}
                `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.map((rows) => rows.map((row) => row.command_id)),
                  Effect.orElseSucceed(() => false as const),
                ));
              const effectiveRoute = yield* resolveEffectiveModelRoute(task);
              const retry =
                effectiveRoute?.strict !== true &&
                Option.isSome(retryAt) &&
                accepted !== false &&
                accepted.length === 0;
              // A dispatched scheduled run keeps the cadence of its slot, as when it finishes.
              const keepCadence =
                accepted !== false && accepted.some((id) => id.endsWith(":scheduled"));
              recoveredSchedule = {
                nextRunAt:
                  retry && Option.isSome(retryAt)
                    ? iso(retryAt.value)
                    : keepCadence
                      ? nextRunAfterRun(task, now, task.nextRunAt)
                      : next,
                retry,
                runCommandIds,
              };
            }
            const modelRouteJson = Result.isSuccess(decoded)
              ? (row.last_run_model_route_json ??
                (decoded.success.modelRoute == null
                  ? null
                  : yield* encodeModelRouteJson(decoded.success.modelRoute)))
              : null;
            yield* sql.withTransaction(
              Effect.gen(function* () {
                const pendingWebhook =
                  typeof row.task_id === "string" && row.task_id.trim() !== ""
                    ? yield* sql<{ delivery_id: string }>`
                        SELECT p.delivery_id
                        FROM scheduled_task_webhook_pending p
                        JOIN scheduled_tasks t ON t.task_id = p.task_id
                        WHERE t.task_id = ${row.task_id}
                          AND p.state = 'running'
                          AND p.delivery_id = t.last_run_webhook_delivery_id
                      `
                    : [];
                const hasPendingWebhook = pendingWebhook.length > 0;
                const retry = recoveredSchedule?.retry === true;
                const rowsUpdated =
                  recoveredSchedule !== null
                    ? yield* sql<{
                        task_id: string | null;
                        last_run_webhook_delivery_id: string | null;
                      }>`
                      UPDATE scheduled_tasks
                      SET last_run_status = 'failed',
                          last_run_error = ${interruptedError},
                          thread_id = ${recoveredThread(recoveredSchedule.runCommandIds)},
                          next_run_at = ${recoveredSchedule.nextRunAt},
                          updated_at = ${nowIso},
                          run_count = run_count + ${retry || hasPendingWebhook ? 0 : 1}
                      WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
                      RETURNING task_id, last_run_webhook_delivery_id
                    `
                    : yield* sql<{
                        task_id: string | null;
                        last_run_webhook_delivery_id: string | null;
                      }>`
                      UPDATE scheduled_tasks
                      SET last_run_status = 'failed',
                          last_run_error = ${interruptedError},
                          updated_at = ${nowIso},
                          run_count = run_count + ${hasPendingWebhook ? 0 : 1}
                      WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
                      RETURNING task_id, last_run_webhook_delivery_id
                    `;
                const updatedRow = rowsUpdated[0];
                if (
                  updatedRow === undefined ||
                  retry ||
                  hasPendingWebhook ||
                  typeof updatedRow.task_id !== "string" ||
                  updatedRow.task_id.trim() === ""
                ) {
                  return;
                }
                const startedAtIso =
                  row.last_run_at !== null && Option.isSome(DateTime.make(row.last_run_at))
                    ? row.last_run_at
                    : nowIso;
                const deliveryId = updatedRow.last_run_webhook_delivery_id;
                const trigger: ScheduledTaskRunTrigger =
                  deliveryId !== null ||
                  (Result.isSuccess(decoded) && decoded.success.schedule.type === "webhook")
                    ? "webhook"
                    : "scheduled";
                const fireKey =
                  deliveryId !== null
                    ? `${updatedRow.task_id}:webhook:${deliveryId}`
                    : `${updatedRow.task_id}:restart-recovery:${startedAtIso}`;
                yield* recordRunRow({
                  status: "failed",
                  threadId: null,
                  taskId: updatedRow.task_id,
                  fireKey,
                  trigger,
                  startedAtIso,
                  completedAtIso: nowIso,
                  error: interruptedError,
                  modelRouteJson,
                  resolvedModelSelectionJson: Result.isSuccess(decoded)
                    ? row.last_run_resolved_model_selection_json
                    : null,
                  modelRouteFallback: Result.isSuccess(decoded)
                    ? row.last_run_model_route_fallback
                    : 0,
                  modelRouteError: Result.isSuccess(decoded)
                    ? row.last_run_model_route_error
                    : null,
                });
              }),
            );
          }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    // Resume outcome watches for turns a restart left unfinished.
    yield* sql<{
      task_id: ScheduledTaskId;
      last_run_at: string;
      pending_outcome_thread_id: ThreadId;
      pending_outcome_message_id: MessageId;
    }>`
      SELECT task_id, last_run_at, pending_outcome_thread_id, pending_outcome_message_id
      FROM scheduled_tasks
      WHERE pending_outcome_message_id IS NOT NULL AND last_run_at IS NOT NULL
    `.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) =>
            watchRunOutcome(
              row.task_id,
              row.last_run_at,
              row.pending_outcome_thread_id,
              row.pending_outcome_message_id,
            ),
          { discard: true },
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not resume scheduled run outcome watches", { cause }),
      ),
    );

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    const list: ScheduledTaskService["Service"]["list"] = () =>
      listRows().pipe(
        Effect.map((tasks) => ({
          tasks,
          timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
        })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const requireDestinationThread = Effect.fn("ScheduledTaskService.requireDestinationThread")(
      function* (threadId: ThreadId, projectId: ProjectId, taskId: ScheduledTaskId) {
        const thread = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not read the destination thread.", { taskId, cause }),
            ),
          );
        if (thread === null || thread.deletedAt !== null) {
          return yield* taskError("That thread no longer exists.", { taskId });
        }
        if (thread.archivedAt !== null) {
          return yield* taskError(
            "That thread is archived. Unarchive it or pick another destination.",
            { taskId },
          );
        }
        if (thread.projectId !== projectId) {
          return yield* taskError("That thread belongs to a different project.", { taskId });
        }
      },
    );

    const upsert: ScheduledTaskService["Service"]["upsert"] = Effect.fn(
      "ScheduledTaskService.upsert",
    )(function* (input) {
      // A webhook task the policy blocks can still be edited while it is off.
      if (input.enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(
          webhookPolicyBlock,
          input.id === undefined ? {} : { taskId: input.id },
        );
      }
      const uuid =
        input.commandId === undefined
          ? yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
          : null;
      const id =
        input.id ??
        (input.commandId
          ? scheduledTaskIdForCommand(input.commandId)
          : ScheduledTaskId.make(`scheduled-task:${uuid}`));
      // Look up by the *resolved* id so idempotent creates (commandId replays)
      // keep their run history, and so real load failures propagate instead
      // of silently resetting an existing row.
      const initial = yield* findTask(id, null);
      // An unchanged destination is not validated (it may be archived). Inherit the
      // binding at commit time so a concurrent unbind cannot restore the old thread.
      const threadId = input.threadId === initial?.threadId ? null : (input.threadId ?? null);
      if (threadId !== null && input.threadMode !== "new_thread") {
        yield* requireDestinationThread(threadId, input.projectId, id);
      }
      const workspaceStrategy = yield* resolveWorkspaceStrategy(
        input.projectId,
        input.workspaceStrategy,
      );
      const origin = yield* readWebhookOrigin;
      const saved = yield* sql
        .withTransaction(
          saveTaskInTx(id, { ...input, threadId, workspaceStrategy }, initial, origin),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not save schedule task.", { taskId: id, cause }),
          ),
        );
      yield* notifyChanged;
      return { task: saved };
    });

    const saveTaskInTx = Effect.fnUntraced(function* (
      id: ScheduledTaskId,
      input: ScheduledTaskUpsertInput,
      initial: ScheduledTask | null,
      origin: WebhookOrigin,
    ) {
      const now = yield* localNow;
      const existing = yield* findTaskWithRow(id, origin);
      const existingTask = existing?.task ?? null;
      if (input.requireExisting === true && existingTask === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      // Preserve a concurrent toggle or departure disable on an unrelated edit.
      const enabled =
        initial?.enabled === input.enabled && existingTask !== null
          ? existingTask.enabled
          : input.enabled;
      if (enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(webhookPolicyBlock, { taskId: id });
      }
      const threadMode = resolveThreadMode(input, existingTask ?? initial);
      const keptThreadId =
        input.threadId ?? (input.unbindThread === true ? null : (existingTask?.threadId ?? null));
      // A bound thread belongs to its project, so moving the task leaves it for a new one.
      const movedOffThread =
        existingTask !== null &&
        existingTask.projectId !== input.projectId &&
        keptThreadId === existingTask.threadId;
      const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
      // Refused on save rather than at run time; a disabled task can still be saved, so one
      // stored above the ceiling can be turned off before its mode is lowered. A task bound to a
      // thread runs in that thread's mode, which the orchestrator checks instead. Checked before
      // the save consumes a webhook secret.
      const modeDenial =
        enabled && threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, input.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });
      // Keep the existing next_run_at when the schedule itself is untouched:
      // editing a title or prompt must not postpone (or resurrect) a due
      // run — only schedule/enabled changes restart the clock.
      const schedule: ScheduledTask["schedule"] =
        input.schedule.type === "webhook"
          ? {
              type: "webhook",
              signature:
                input.schedule.signature == null
                  ? null
                  : {
                      header: input.schedule.signature.header.toLowerCase(),
                      encoding: input.schedule.signature.encoding,
                      prefix: input.schedule.signature.prefix,
                    },
              maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
              ...(input.schedule.dedupe === undefined
                ? existingTask?.schedule.type === "webhook" &&
                  existingTask.schedule.dedupe !== undefined
                  ? { dedupe: existingTask.schedule.dedupe }
                  : {}
                : { dedupe: input.schedule.dedupe }),
              ...webhookFilters(
                // Omitted keeps the stored filters, so a client that predates
                // them can re-save a task without clearing them.
                input.schedule.filters ??
                  (existingTask?.schedule.type === "webhook"
                    ? existingTask.schedule.filters
                    : undefined),
              ),
            }
          : input.schedule.type === "once"
            ? { type: "once", runAt: iso(DateTime.makeUnsafe(input.schedule.runAt)) }
            : input.schedule;
      const scheduleUnchanged =
        existingTask !== null &&
        existingTask.enabled === enabled &&
        isSameSchedule(existingTask.schedule, schedule);
      const consumed = schedule.type === "once" && schedule.runAt === existing?.row.consumed_run_at;
      if (!scheduleUnchanged && !consumed) yield* requireFutureOnce({ enabled, schedule }, now, id);
      let webhook;
      if (input.schedule.type === "webhook") {
        const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
        const token = existing?.token ?? (yield* newWebhookToken);
        const signature = input.schedule.signature;
        // A secretRef is a value the user entered for an agent; this
        // save consumes it, so it cannot be used again. A replay of a
        // save that already used it keeps the secret that save stored.
        const replay = input.commandId !== undefined && existing?.secret != null;
        const fromRef =
          signature?.secretRef === undefined
            ? undefined
            : yield* secretRequests
                .consume({ ref: signature.secretRef, projectId: input.projectId })
                .pipe(
                  Effect.catch((error) =>
                    replay ? Effect.void : Effect.fail(taskError(error.message, { taskId: id })),
                  ),
                );
        // A ref, when given, is the only source: a plain secret sent
        // alongside it must not replace what a replayed save stored.
        const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
        const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
        const secretChanged = signature == null || provided !== undefined || existing === null;
        if (signature != null && secret === null) {
          return yield* taskError("A webhook signature check needs a signing secret.", {
            taskId: id,
          });
        }
        webhook = { token, secret, secretChanged };
      } else {
        webhook = { token: null, secret: null, secretChanged: true };
      }
      const modelRoute =
        input.modelRoute === undefined ? (existingTask?.modelRoute ?? null) : input.modelRoute;
      const gateScript =
        input.gateScript === undefined ? existingTask?.gateScript : input.gateScript;
      const restoredNextRunAt = nextRunAt({ enabled, schedule }, now);
      const { createdFrom } = existingTask ?? initial ?? input;
      const task: ScheduledTask = {
        id,
        title: input.title,
        prompt: input.prompt,
        enabled,
        schedule,
        projectId: input.projectId,
        threadId,
        threadMode,
        // Omitted keeps the stored mode, so clients and tools that predate it keep it on re-save.
        sendMode: input.sendMode ?? existingTask?.sendMode ?? "queue",
        workspaceStrategy: input.workspaceStrategy,
        modelSelection: input.modelSelection,
        ...(modelRoute === null ? {} : { modelRoute }),
        ...(existingTask?.resolvedModelSelection === undefined
          ? {}
          : { resolvedModelSelection: existingTask.resolvedModelSelection }),
        ...(existingTask?.modelRouteFallback === undefined
          ? {}
          : { modelRouteFallback: existingTask.modelRouteFallback }),
        ...(existingTask?.modelRouteError === undefined
          ? {}
          : { modelRouteError: existingTask.modelRouteError }),
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: existingTask?.createdBy ?? initial?.createdBy ?? input.createdBy ?? "user",
        creationSource: input.creationSource ?? "web",
        ...(createdFrom === undefined ? {} : { createdFrom }),
        createdAt: existingTask?.createdAt ?? iso(now),
        updatedAt: iso(now),
        nextRunAt: scheduleUnchanged ? existingTask.nextRunAt : restoredNextRunAt,
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        ...(existingTask?.lastRunQueued === true ? { lastRunQueued: true } : {}),
        ...(existingTask?.lastRunInProgress === true ? { lastRunInProgress: true } : {}),
        runCount: existingTask?.runCount ?? 0,
        ...(gateScript == null ? {} : { gateScript }),
      };
      yield* saveTask(
        task,
        input.requireExisting === true,
        input.sendMode,
        scheduleUnchanged ? existingTask.schedule : null,
        threadId === null && input.unbindThread === true ? (existingTask?.threadId ?? null) : null,
        webhook,
        input.modelRoute !== undefined,
        restoredNextRunAt,
      );
      return (yield* findTask(id, origin)) ?? task;
    });

    const setEnabledInTx = Effect.fnUntraced(function* (
      input: ScheduledTaskSetEnabledInput,
      origin: WebhookOrigin,
    ) {
      const entry = yield* findTaskWithRow(input.id, origin);
      if (entry === null) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      const existing = entry.task;
      if (existing.enabled === input.enabled) return { task: existing, changed: false };
      if (
        input.enabled &&
        existing.schedule.type === "webhook" &&
        webhookPolicyBlock !== undefined
      ) {
        return yield* taskError(webhookPolicyBlock, { taskId: input.id });
      }
      const modeDenial =
        input.enabled && existing.threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) {
        return yield* taskError(modeDenial, { taskId: input.id });
      }
      const now = yield* localNow;
      if (
        existing.schedule.type !== "once" ||
        existing.schedule.runAt !== entry.row.consumed_run_at
      )
        yield* requireFutureOnce(
          { enabled: input.enabled, schedule: existing.schedule },
          now,
          input.id,
        );
      const next = nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now);
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET enabled = ${input.enabled ? 1 : 0},
              next_run_at = CASE WHEN json_extract(schedule_json, '$.runAt') = consumed_run_at
                THEN NULL ELSE ${next} END,
              last_run_model_route_json = ${invalidateTimerAndHold},
              updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND schedule_json = ${entry.row.schedule_json}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not update schedule task.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError(
          "Schedule task changed or was deleted. Reload the task and try again.",
          {
            taskId: input.id,
          },
        );
      }
      return {
        task: (yield* findTask(input.id, origin)) ?? existing,
        changed: true,
      };
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (input) {
      const origin = yield* readWebhookOrigin;
      const existing = yield* findTask(input.id, origin);
      if (existing !== null && existing.enabled === input.enabled) return { task: existing };
      const result = yield* sql
        .withTransaction(setEnabledInTx(input, origin))
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not update schedule task.", { taskId: input.id, cause }),
          ),
        );
      if (result.changed) yield* notifyChanged;
      return { task: result.task };
    });

    const forgetWebhookTask = (id: ScheduledTaskId) =>
      Effect.all(
        [
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookRejectedRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookDedupeLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookFilteredLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookPermits, (permits) => {
            const next = new Map(permits);
            next.delete(id);
            return next;
          }),
          clearPendingRecovery(id),
        ],
        { discard: true },
      );

    const deleteTask: ScheduledTaskService["Service"]["delete"] = (input) =>
      deleteRow(input.id).pipe(
        Effect.andThen(forgetWebhookTask(input.id)),
        Effect.andThen(notifyChanged),
        Effect.as({ id: input.id }),
      );

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const removed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            yield* sql`
            DELETE FROM scheduled_task_runs
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            return yield* sql<{ task_id: ScheduledTaskId }>`
            DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING task_id
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete thread's schedule tasks.", { cause }),
          ),
        );
      yield* Effect.forEach(removed, ({ task_id }) => forgetWebhookTask(task_id), {
        discard: true,
      });
      if (removed.length > 0) yield* notifyChanged;
    });

    const moveThreadTasks: ScheduledTaskService["Service"]["moveThreadTasks"] = Effect.fn(
      "ScheduledTaskService.moveThreadTasks",
    )(function* (input) {
      if (input.threadIds.length === 0) return;
      const now = yield* localNow;
      const moved = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<ScheduledTaskRow>`
              SELECT * FROM scheduled_tasks
              WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
            `;
            for (const row of rows) {
              const held =
                row.last_run_status === "held" && row.last_run_model_route_json !== null
                  ? Option.getOrUndefined(decodeHeldRoute(row.last_run_model_route_json))
                  : undefined;
              const hadActiveScheduledHold =
                held !== undefined &&
                held._hold.cancelled !== true &&
                held._hold.trigger !== "manual" &&
                row.next_run_at !== null &&
                held._hold.retryAt === row.next_run_at;
              let restoredNextRunAt = row.next_run_at;
              if (hadActiveScheduledHold) {
                const decoded = yield* Effect.result(decodeRow(row));
                if (Result.isSuccess(decoded)) {
                  restoredNextRunAt = nextRunAt(decoded.success, now);
                }
              }
              yield* sql`
                UPDATE scheduled_tasks
                SET project_id = ${input.projectId},
                    last_run_model_route_json = ${invalidateTimerAndHold},
                    next_run_at = ${restoredNextRunAt}
                WHERE task_id = ${row.task_id}
              `;
            }
            return rows;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not move the thread's schedule tasks.", { cause }),
          ),
        );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (input: ScheduledTaskRunNowInput) {
      if (input.expectedNextRunAt !== undefined && input.consumeSchedule !== true)
        return yield* taskError("Set consumeSchedule to true when passing expectedNextRunAt.", {
          taskId: input.id,
        });
      const task = yield* loadTask(input.id);
      const consumeNextRunAt = input.expectedNextRunAt;
      if (input.consumeSchedule === true && consumeNextRunAt === undefined)
        return yield* taskError("Pass expectedNextRunAt to consume a one-time schedule.", {
          taskId: input.id,
        });
      if ((yield* Ref.get(interruptedTimers)).has(task.id)) {
        return yield* taskError("Schedule task is already running.", { taskId: task.id });
      }
      if (task.schedule.type === "webhook" && consumeNextRunAt === undefined) {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      return yield* runTask(
        task,
        "manual",
        undefined,
        undefined,
        undefined,
        undefined,
        consumeNextRunAt,
      ).pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("Could not run schedule task.", { taskId: input.id, cause }),
        ),
      );
    });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = Effect.fn(
      "ScheduledTaskService.rotateWebhookToken",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type !== "webhook") {
        return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
      }
      const token = yield* newWebhookToken;
      const now = yield* localNow;
      // Matching created_at keeps a rotation from landing on a task deleted
      // and recreated under the same id since it was loaded.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
      }
      yield* notifyChanged;
      return { task: yield* loadTask(input.id) };
    });

    const deliveryHeaders = (row: WebhookDeliverySummaryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliverySummaryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      pendingWindow: row.outcome === "accepted" && row.pending_window === 1,
      held: row.outcome === "accepted" && row.pending_held === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliverySummaryRow>`
        SELECT
          d.delivery_id, d.task_id, d.received_at, d.method, d.headers_json,
          d.body_bytes, d.outcome, d.signature_verified, d.missing_fields_json, d.error,
          EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching', 'held')) AS pending_window,
          EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state = 'held') AS pending_held
        FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          deliveries: rows
            .filter(
              (row) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(row.outcome),
            )
            .map(decodeDeliverySummary),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = Effect.fn(
      "ScheduledTaskService.getWebhookDelivery",
    )(function* (input) {
      const rows = yield* sql<WebhookDeliveryRow>`
          SELECT d.*,
            EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
              WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching', 'held')) AS pending_window,
            EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
              WHERE p.delivery_id = d.delivery_id AND p.state = 'held') AS pending_held
          FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
        ),
      );
      const row = rows[0];
      if (
        row === undefined ||
        (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(row.outcome))
      ) {
        return yield* taskError("Webhook delivery not found.", { taskId: input.id });
      }
      return {
        delivery: {
          ...decodeDeliverySummary(row),
          query: row.query,
          headers: deliveryHeaders(row),
          body: row.body,
          bodyTruncated: row.body_truncated === 1,
          renderedPrompt: row.rendered_prompt,
        },
      };
    });

    const deliveryRequestBody = (request: WebhookTriggerRequest) => {
      const truncated = request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      return {
        truncated,
        // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
        body: truncated
          ? new TextDecoder().decode(request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT), {
              stream: true,
            })
          : request.bodyText,
      };
    };
    const replaceDeliveryRequest = (deliveryId: string, request: WebhookTriggerRequest) => {
      const logged = deliveryRequestBody(request);
      return sql`UPDATE scheduled_task_webhook_deliveries SET
        method = ${request.method}, query = ${redactQuery(request.query)},
        headers_json = ${encodeHeadersJson(redactHeaders(request.headers))}, body = ${logged.body},
        body_bytes = ${request.body.byteLength}, body_truncated = ${logged.truncated ? 1 : 0}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid, Effect.mapError(dedupeError));
    };

    // Each suppression bucket retains its own rows, never real run history.
    const deliveryBucket = (outcome: string, error: string | undefined) =>
      outcome === "filtered"
        ? "filtered"
        : outcome === "duplicate" ||
            outcome === "coalesced" ||
            outcome === "rate_limited" ||
            error === PROMPT_TOO_LONG
          ? "dedupe"
          : "main";
    const pruneDeliveries = (
      taskId: string,
      retentionBucket: ReturnType<typeof deliveryBucket>,
    ) => {
      const rowBucket = sql.literal(`CASE WHEN outcome = 'filtered' THEN 'filtered'
        WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited') OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
        ELSE 'main' END`);
      return sql`
        DELETE FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
          AND delivery_id NOT IN (
            SELECT delivery_id FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${retentionBucket === "main" ? WEBHOOK_DELIVERY_RETENTION : retentionBucket === "filtered" ? WEBHOOK_FILTERED_DELIVERY_RETENTION : WEBHOOK_DEDUPE_DELIVERY_RETENTION}
          )
      `;
    };

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const { truncated, body: loggedBody } = deliveryRequestBody(input.request);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Require the task to exist so deletes cannot leave deliveries for a recreated task.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt === null ? null : loggedWebhookPrompt(input.renderedPrompt)},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* pruneDeliveries(input.taskId, deliveryBucket(input.outcome, input.error));
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = 'dispatch_failed', error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt moves the row into the suppression bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket("dispatch_failed", message));
          }),
        )
        .pipe(Effect.ignore);

    /** Sliding one-minute window for deliveries that can start work. */
    const takeRateSlot = (
      id: ScheduledTaskId,
      nowMs: number,
      rateWindows = webhookRateWindows,
      reservation = { at: nowMs },
    ) =>
      Ref.modify(
        rateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((entry) => nowMs - entry.at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, reservation], rejectedLogged: false }),
          ];
        },
      );

    const takeDedupeLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(webhookDedupeLogWindows, (windows) => {
        const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
        return recent.length >= WEBHOOK_DEDUPE_LOG_PER_MINUTE
          ? ([false, windows] as const)
          : ([true, new Map(windows).set(id, [...recent, nowMs])] as const);
      });
    const releaseReplay = (deliveryId: string) =>
      releaseWebhookReplay(deliveryId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(dedupeError),
      );
    /** Sliding one-minute window of filtered requests written to the delivery log. */
    const takeFilteredLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookFilteredLogWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>] => {
          const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
          return recent.length >= WEBHOOK_FILTERED_LOG_PER_MINUTE
            ? [false, windows]
            : [true, new Map(windows).set(id, [...recent, nowMs])];
        },
      );

    const webhookPermit = Effect.fn("ScheduledTaskService.webhookPermit")(function* (
      id: ScheduledTaskId,
    ) {
      const existing = (yield* Ref.get(webhookPermits)).get(id);
      if (existing !== undefined) return existing;
      const created = yield* Semaphore.make(1);
      return yield* Ref.modify(webhookPermits, (permits) => {
        const raced = permits.get(id);
        return raced === undefined
          ? [created, new Map(permits).set(id, created)]
          : [raced, permits];
      });
    });

    const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
      function* (deliveryId: string) {
        yield* releaseReplay(deliveryId);
        yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
          SELECT substr(value, ${"delivery:relay:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
          WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:relay:%'
        )`.pipe(Effect.mapError(dedupeError));
        if (deliveryId.startsWith("delivery:relay:"))
          yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${deliveryId.slice("delivery:relay:".length)}`.pipe(
            Effect.mapError(dedupeError),
          );
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const runWebhookDelivery = Effect.fn("ScheduledTaskService.runWebhookDelivery")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
      request?: WebhookRequest,
    ) {
      const runOutcome = (outcome: "started" | "skipped" | "failed") =>
        Effect.all([
          Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
          Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
        ]);
      const disposition = yield* Ref.make<"pending" | "dispatched" | "reconcile" | "deferred">(
        "pending",
      );
      return yield* runTask(task, "webhook", {
        deliveryId,
        prompt,
        ...(request === undefined ? {} : { request }),
        disposition,
      }).pipe(
        Effect.flatMap((result) =>
          result.deferredHold
            ? runOutcome("skipped").pipe(Effect.as("deferred" as const))
            : result.dispatchFailed
              ? runOutcome("failed").pipe(
                  Effect.andThen(
                    markDeliveryFailed(
                      deliveryId,
                      ("dispatchError" in result && result.dispatchError) ||
                        "The run failed to start.",
                    ),
                  ),
                  Effect.andThen(releaseFailedDelivery(deliveryId)),
                  Effect.as("done" as const),
                )
              : runOutcome("started").pipe(Effect.as("done" as const)),
        ),
        Effect.catchTags({
          WebhookDeliverySkipped: (skipped) =>
            runOutcome("skipped").pipe(
              Effect.andThen(markDeliveryFailed(deliveryId, skipped.reason)),
              Effect.andThen(releaseFailedDelivery(deliveryId)),
              Effect.as("done" as const),
            ),
        }),
        // Dispatch success owns the replay key even if later bookkeeping fails.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const state = yield* Ref.get(disposition);
            if (state === "deferred") return "deferred" as const;
            if (state === "reconcile") return "stop" as const;
            const started = state === "dispatched";
            yield* Effect.logWarning("Webhook dispatch failed", { taskId: task.id, cause });
            yield* runOutcome(started ? "started" : "failed");
            yield* markDeliveryFailed(
              deliveryId,
              started
                ? "The run started, but completion could not be recorded."
                : "The run failed to start.",
            );
            if (!started) {
              const nowIso = iso(yield* localNow);
              const recorded = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const counted = yield* sql`
                      UPDATE scheduled_task_webhook_pending SET state = 'failed'
                      WHERE delivery_id = ${deliveryId} AND state = 'running'
                      RETURNING delivery_id
                    `;
                    if (counted.length === 0) return false;
                    const [updated] = yield* sql<{
                      last_run_at: string | null;
                      last_run_error: string | null;
                      model_route_json: string | null;
                    }>`
                      UPDATE scheduled_tasks SET run_count = run_count + 1
                      WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
                        AND last_run_webhook_delivery_id = ${deliveryId}
                      RETURNING last_run_at, last_run_error, model_route_json
                    `;
                    if (updated === undefined) return false;
                    yield* recordRunRow({
                      status: "failed",
                      threadId: null,
                      taskId: task.id,
                      fireKey: `${task.id}:webhook:${deliveryId}`,
                      trigger: "webhook",
                      startedAtIso: updated.last_run_at ?? nowIso,
                      completedAtIso: nowIso,
                      error: updated.last_run_error ?? errorMessage(cause),
                      modelRouteJson: updated.model_route_json,
                      resolvedModelSelectionJson: null,
                      modelRouteFallback: 0,
                      modelRouteError: null,
                    });
                    return true;
                  }),
                )
                .pipe(Effect.mapError(dedupeError));
              if (recorded) yield* notifyChanged;
              yield* releaseFailedDelivery(deliveryId);
            }
            // Pending windows retry the same command id to finish bookkeeping.
            return started ? ("stop" as const) : ("done" as const);
          }),
        ),
      );
    });

    // Delivery attributes belong to the enclosing triggerWebhook span.
    const observeDelivery = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) {
      const source = request.relayDeliveryId === undefined ? "direct" : "relay";
      yield* Effect.annotateCurrentSpan({
        "scheduled_task.webhook.outcome": outcome,
        "scheduled_task.webhook.source": source,
      });
      yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
      if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
        const heldMs = Math.max(
          0,
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
        );
        yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
        yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
      }
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      triggerWebhookUnobserved(request).pipe(
        // Accepted deliveries may have queued a coalescing window.
        Effect.ensuring(pendingWebhooks.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    // triggerWebhook owns the operation span and its task-id annotation.
    const triggerWebhookUnobserved = Effect.fnUntraced(function* (request: WebhookTriggerRequest) {
      // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
      if (webhookPolicyBlock !== undefined) {
        return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
          Effect.as({ _tag: "blocked_by_policy" as const }),
        );
      }
      const taskId = decodeTaskId(request.hookId);
      const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
        Effect.as({ _tag: "not_found" as const }),
      );
      if (Option.isNone(taskId)) return yield* notFound;
      const rows = yield* getRows(taskId.value).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
        ),
      );
      const row = rows[0];
      // A wrong token is indistinguishable from an unknown hook, so the URL
      // does not reveal which hooks exist.
      if (
        row === undefined ||
        row.webhook_token === null ||
        !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
          Effect.provideService(Digest.Digest, digest),
        ))
      ) {
        return yield* notFound;
      }
      const task = yield* decodeRow(row);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
      const schedule = task.schedule;
      if (schedule.type !== "webhook") return yield* notFound;

      const now = yield* localNow;
      // Anyone can reach the tunnel directly and set the relay's header, so
      // a receive time is never later than now: a future one would pin the
      // delivery in the log and slip past the task's max age.
      const receivedAt =
        request.receivedAt === undefined
          ? now
          : DateTime.min(
              Option.getOrElse(DateTime.make(request.receivedAt), () => now),
              now,
            );
      const observe = (outcome: WebhookDeliveryOutcome) =>
        observeDelivery(request, outcome, receivedAt, now);
      const deliveryId = ScheduledTaskWebhookDeliveryId.make(
        request.relayDeliveryId === undefined
          ? `delivery:${yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
              )}`
          : `delivery:relay:${request.relayDeliveryId}`,
      );
      // Claimed in its own table, kept longer than the relay holds a request,
      // because the delivery log is trimmed. A rate-limited delivery stays
      // held on the relay, so it must give up its claim or the next pass
      // would treat it as already delivered.
      let claimAcquired = false;
      const releaseClaim = <A>(result: A) =>
        !claimAcquired || request.relayDeliveryId === undefined
          ? Effect.succeed(result)
          : sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE relay_delivery_id = ${request.relayDeliveryId}
              `.pipe(Effect.ignore, Effect.as(result));
      // From the claim until the run is forked nothing may interrupt: a
      // request dropped in between (the relay hangs up after its timeout)
      // would leave a claimed delivery that never runs, or a queue slot that
      // is never released.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (request.relayDeliveryId !== undefined) {
            const claimed = yield* sql<{ relay_delivery_id: string }>`
                INSERT INTO scheduled_task_webhook_relay_deliveries
                  (relay_delivery_id, task_id, seen_at)
                VALUES (${request.relayDeliveryId}, ${task.id}, ${iso(now)})
                ON CONFLICT (relay_delivery_id) DO NOTHING
                RETURNING relay_delivery_id
              `.pipe(
              Effect.mapError((cause) =>
                taskError("Could not record webhook delivery.", { taskId: task.id, cause }),
              ),
            );
            if (claimed.length === 0) {
              yield* observe("duplicate");
              return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
            }
            claimAcquired = true;
            yield* sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE seen_at < ${iso(DateTime.subtract(now, { hours: 48 }))}
              `.pipe(Effect.ignore);
          }
          const log = (
            outcome: ScheduledTaskWebhookDeliveryOutcome,
            details: {
              readonly signatureVerified?: boolean;
              readonly missing?: ReadonlyArray<string>;
              readonly renderedPrompt?: string;
              readonly error?: string;
            } = {},
          ) =>
            recordDelivery({
              id: deliveryId,
              taskId: task.id,
              receivedAt: iso(receivedAt),
              request,
              outcome,
              signatureVerified: details.signatureVerified ?? false,
              missing: details.missing ?? [],
              renderedPrompt: details.renderedPrompt ?? null,
              ...(details.error === undefined ? {} : { error: details.error }),
            });

          // Reject floods before signature work or rejection-log writes; valid
          // deliveries give this reservation back once validation succeeds.
          const rejectionReservation = { at: DateTime.toEpochMillis(now) };
          const rejectionSlot = yield* takeRateSlot(
            task.id,
            DateTime.toEpochMillis(now),
            webhookRejectedRateWindows,
            rejectionReservation,
          );
          if (rejectionSlot !== "allowed") {
            if (rejectionSlot === "first_rejected") yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          if (!task.enabled) {
            yield* log("disabled");
            yield* observe("disabled");
            return { _tag: "disabled" as const };
          }
          const signature = schedule.signature;
          if (signature !== null) {
            const verified =
              row.webhook_secret !== null &&
              (yield* verifyWebhookSignature({
                signature,
                secret: row.webhook_secret,
                headers: request.headers,
                body: request.body,
              }).pipe(Effect.provideService(Mac.Mac, mac)));
            if (!verified) {
              yield* log("rejected_signature");
              yield* observe("rejected_signature");
              return { _tag: "rejected_signature" as const };
            }
          }
          const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
          if (
            maxAgeMinutes !== null &&
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) >
              maxAgeMinutes * 60_000
          ) {
            yield* log("expired", { signatureVerified: signature !== null });
            yield* observe("expired");
            return { _tag: "expired" as const };
          }

          const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
            const current = windows.get(task.id);
            if (current === undefined) return windows;
            return new Map(windows).set(task.id, {
              ...current,
              accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
            });
          });

          const failedFilter = findFailedWebhookFilter(schedule.filters ?? [], request);
          if (failedFilter !== null) {
            if (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now))) {
              yield* log("filtered", {
                signatureVerified: signature !== null,
                error: describeFailedWebhookFilter(failedFilter),
              });
            }
            yield* refundRejectionSlot;
            yield* observe("filtered");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "filtered" as const,
            });
          }

          const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
          if (
            schedule.dedupe === undefined &&
            (runWindow?.accepted.filter((entry) => DateTime.toEpochMillis(now) - entry.at < 60_000)
              .length ?? 0) >= WEBHOOK_RATE_LIMIT_PER_MINUTE
          ) {
            if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
              yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
            Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
          );
          const queueKey = `${task.id}\u0000${task.createdAt}`;
          const checkCapacity = Effect.gen(function* () {
            const [row] = yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running', 'held')`;
            if (
              (row?.count ?? 0) + ((yield* Ref.get(webhookQueued)).get(queueKey) ?? 0) >=
              WEBHOOK_MAX_QUEUED_PER_TASK
            )
              return yield* Effect.fail("queue_full" as const);
          }).pipe(
            Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))),
          );
          const admit = <A, E>(effect: Effect.Effect<A, E>) =>
            sql.withTransaction(effect).pipe(
              Effect.catch((cause) =>
                cause === "first_rejected" || cause === "rejected" || cause === "queue_full"
                  ? Effect.succeed({
                      outcome:
                        cause === "queue_full"
                          ? ("queue_full" as const)
                          : ("rate_limited" as const),
                      log: cause === "first_rejected",
                    })
                  : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
              ),
            );
          const deduped =
            schedule.dedupe === undefined
              ? "run"
              : yield* admit(
                  Effect.gen(function* () {
                    const outcome = yield* acceptWebhookDedupe(
                      task,
                      request,
                      deliveryId,
                      DateTime.toEpochMillis(now),
                      reserve,
                      takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)),
                      checkCapacity,
                      (ownerId) => replaceDeliveryRequest(ownerId, request),
                    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                    if (
                      outcome === "pending" ||
                      outcome === "coalesced" ||
                      (outcome === "duplicate" &&
                        (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now))))
                    )
                      yield* log(outcome === "pending" ? "accepted" : outcome, {
                        signatureVerified: signature !== null,
                      });
                    return outcome;
                  }),
                );
          if (typeof deduped !== "string") {
            yield* refundRejectionSlot;
            if (deduped.log) yield* log("rate_limited");
            yield* observe(deduped.outcome);
            return yield* releaseClaim({ _tag: "rate_limited", outcome: deduped.outcome } as const);
          }
          if (deduped !== "run") {
            if (deduped !== "coalesced" && deduped !== "coalesced_unlogged")
              yield* refundRejectionSlot;
            const outcome =
              deduped === "pending"
                ? "accepted"
                : deduped === "coalesced_unlogged"
                  ? "coalesced"
                  : deduped;
            yield* observe(outcome);
            if (deduped === "duplicate")
              return yield* releaseClaim({ _tag: "accepted", deliveryId, outcome } as const);
            claimAcquired = false;
            return { _tag: "accepted", deliveryId, outcome } as const;
          }
          const frameId = yield* random.randomBytes(6).pipe(
            Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
            Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
          );
          const rendered = renderWebhookPrompt(task.prompt, request, frameId);
          // Providers trim the prompt before checking, so whitespace around
          // it is free.
          if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
            yield* log("dispatch_failed", {
              signatureVerified: signature !== null,
              missing: rendered.missing,
              renderedPrompt: rendered.prompt,
              error: PROMPT_TOO_LONG,
            });
            yield* releaseReplay(deliveryId);
            yield* observe("prompt_too_long");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "prompt_too_long" as const,
            });
          }
          // Bound the deliveries one task holds, so steady traffic to a stuck
          // task cannot pile up parked fibers.
          yield* refundRejectionSlot;
          let queueReserved = false;
          const release = Effect.suspend(() => {
            if (!queueReserved) return Effect.void;
            queueReserved = false;
            return Ref.update(webhookQueued, (counts) => {
              const next = new Map(counts);
              const count = (next.get(queueKey) ?? 1) - 1;
              if (count <= 0) next.delete(queueKey);
              else next.set(queueKey, count);
              return next;
            });
          });
          // Serialize immediate reservations with persisted window admission.
          const reserveImmediate = Effect.gen(function* () {
            yield* checkCapacity;
            yield* reserve;
            yield* Ref.update(webhookQueued, (counts) =>
              new Map(counts).set(queueKey, (counts.get(queueKey) ?? 0) + 1),
            );
            queueReserved = true;
          });
          const admitted = yield* admit(
            Effect.gen(function* () {
              const outcome = yield* acceptImmediateWebhookDedupe(
                task,
                request,
                deliveryId,
                DateTime.toEpochMillis(now),
                reserveImmediate,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (outcome === "duplicate") {
                if (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))
                  yield* log("duplicate", { signatureVerified: signature !== null });
              } else
                yield* log("accepted", {
                  signatureVerified: signature !== null,
                  missing: rendered.missing,
                  renderedPrompt: rendered.prompt,
                });
              return outcome;
            }),
          ).pipe(Effect.onError(() => release));
          if (typeof admitted !== "string") {
            yield* release;
            if (admitted.log) yield* log("rate_limited");
            yield* observe(admitted.outcome);
            return yield* releaseClaim({
              _tag: "rate_limited",
              outcome: admitted.outcome,
            } as const);
          }
          if (admitted === "duplicate") {
            yield* release;
            yield* observe("duplicate");
            return yield* releaseClaim({
              _tag: "accepted",
              deliveryId,
              outcome: "duplicate",
            } as const);
          }
          yield* observe("accepted");
          const permit = yield* webhookPermit(task.id);
          yield* runWebhookDelivery(task, deliveryId, rendered.prompt, request).pipe(
            permit.withPermits(1),
            Effect.ensuring(release),
            // A relay-delivered webhook is traced to the relay; the run it starts is local work
            // whose spans carry workspace paths.
            withLocalTracing,
            Effect.forkIn(serviceScope),
          );
          // Dispatch owns the accepted delivery now; retries must keep its claim.
          claimAcquired = false;
          return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
        }).pipe(
          Effect.onError(() =>
            Effect.all([
              releaseClaim(undefined),
              (request.relayDeliveryId === undefined || claimAcquired
                ? releaseReplay(deliveryId)
                : Effect.void
              ).pipe(Effect.ignore),
            ]),
          ),
        ),
      );
    });

    const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingWebhooks", {
      attributes: routineSpan,
    })(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (yield* pendingWebhooks.isIdle(now)) return;
      const readVersion = yield* pendingWebhooks.version;
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state IN ('pending', 'held') AND due_at <= ${now}`;
      const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
        SELECT DISTINCT task_id FROM scheduled_task_webhook_pending WHERE state IN ('dispatching', 'running', 'completed', 'failed')
      `.pipe(NodeSqliteClient.readOnly);
      // Workers can leave rows behind to retry, so keep polling while any are claimed.
      if (tasks.length === 0) {
        const [next] = yield* sql<{ due_at: number | null }>`
          SELECT MIN(due_at) AS due_at FROM scheduled_task_webhook_pending WHERE state IN ('pending', 'held')
        `.pipe(NodeSqliteClient.readOnly);
        yield* pendingWebhooks.record(readVersion, next?.due_at ?? Infinity, now);
      }
      yield* Effect.forEach(
        tasks,
        ({ task_id: taskId }) => {
          // One worker per task waits on its permit, then drains persisted rows in order.
          // Other tasks remain independent and ticks never reload an active task's payloads.
          const dispatch = Effect.gen(function* () {
            while (true) {
              const [entry] = yield* sql<{
                delivery_id: string;
                task_json: string;
                request_json: string;
                state: string;
              }>`
              SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
              WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
            `.pipe(NodeSqliteClient.readOnly);
              if (entry === undefined) return;
              const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
              if (entry.state === "completed" || entry.state === "failed") {
                if (entry.state === "failed") {
                  yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
                  yield* releaseFailedDelivery(entry.delivery_id);
                }
                yield* remove;
                continue;
              }
              // An accepted command belongs to its original thread, even if the task was rebound.
              // Finish its bookkeeping before parsing or dispatching the pending request again.
              if (entry.state === "running") {
                const fireKey = `${taskId}:webhook:${entry.delivery_id}`;
                const [receipt] = yield* sql<{ aggregate_id: ThreadId }>`
                  SELECT aggregate_id FROM orchestration_command_receipts
                  WHERE command_id = ${`scheduled-task:${fireKey}`} AND status = 'accepted'
                `.pipe(NodeSqliteClient.readOnly);
                if (receipt !== undefined) {
                  const threadId = receipt.aggregate_id;
                  const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
                  // Only this delivery's own record counts; a missing one stays unknown.
                  const [record] = yield* sql<{
                    route: string | null;
                    resolved: string | null;
                    fallback: number;
                    error: string | null;
                  }>`
                    SELECT last_run_model_route_json AS route,
                      last_run_resolved_model_selection_json AS resolved,
                      last_run_model_route_fallback AS fallback,
                      last_run_model_route_error AS error
                    FROM scheduled_tasks
                    WHERE task_id = ${taskId} AND last_run_webhook_delivery_id = ${entry.delivery_id}
                  `.pipe(NodeSqliteClient.readOnly);
                  const modelRoute =
                    record === undefined || record.route === null
                      ? null
                      : yield* decodeModelRouteJson(record.route).pipe(
                          Effect.orElseSucceed(() => null),
                        );
                  const modelRouteFallback = modelRoute === null ? 0 : (record?.fallback ?? 0);
                  const modelRouteError = modelRoute === null ? null : (record?.error ?? null);
                  const { routeResolution } = yield* acceptedOccurrenceOutcome(
                    {
                      fireKey,
                      trigger: "webhook",
                      commandId: CommandId.make(`scheduled-task:${fireKey}`),
                      messageId,
                      deliveryId: entry.delivery_id,
                    },
                    receiptResolution(modelRoute),
                    threadId,
                  );
                  const modelRouteJson =
                    modelRoute === null ? null : yield* encodeModelRouteJson(modelRoute);
                  // A fallback run records no resolved model, the same as a normal completion.
                  const resolvedModelSelectionJson =
                    modelRoute === null || modelRouteFallback === 1
                      ? null
                      : (record?.resolved ??
                        (routeResolution.resolvedModelSelection === null
                          ? null
                          : yield* encodeModelSelectionJson(
                              routeResolution.resolvedModelSelection,
                            )));
                  const completedAtIso = iso(yield* localNow);
                  const recorded = yield* sql.withTransaction(
                    Effect.gen(function* () {
                      // Count each running window once, even when a newer run owns the outcome.
                      const counted = yield* sql`
                        UPDATE scheduled_tasks SET run_count = run_count + 1
                        WHERE task_id = ${taskId} AND EXISTS (
                          SELECT 1 FROM scheduled_task_webhook_pending
                          WHERE delivery_id = ${entry.delivery_id} AND state = 'running'
                        ) RETURNING task_id
                      `;
                      if (counted.length === 0) return null;
                      yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL
                      WHERE delivery_id = ${entry.delivery_id}`;
                      const [latest] = yield* sql<{ last_run_at: string }>`
                        UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL,
                          thread_id = ${recoveredWebhookThread}, pending_outcome_thread_id = ${threadId},
                          pending_outcome_message_id = ${messageId},
                          last_run_model_route_json = ${modelRouteJson},
                          last_run_resolved_model_selection_json = ${resolvedModelSelectionJson},
                          last_run_model_route_fallback = ${modelRouteFallback},
                          last_run_model_route_error = ${modelRouteError}
                        WHERE task_id = ${taskId} AND last_run_webhook_delivery_id = ${entry.delivery_id}
                        RETURNING last_run_at
                      `;
                      yield* remove;
                      if (latest === undefined) return null;
                      const runRowId = yield* recordRunRow({
                        taskId,
                        fireKey,
                        trigger: "webhook",
                        startedAtIso: latest.last_run_at,
                        completedAtIso,
                        status: "succeeded",
                        error: null,
                        threadId,
                        modelRouteJson,
                        resolvedModelSelectionJson,
                        modelRouteFallback,
                        modelRouteError,
                      });
                      return { startedAtIso: latest.last_run_at, runRowId };
                    }),
                  );
                  yield* notifyChanged;
                  if (recorded !== null) {
                    yield* watchRunOutcome(
                      taskId,
                      recorded.startedAtIso,
                      threadId,
                      messageId,
                      recorded.runRowId,
                    );
                  }
                  continue;
                }
              }
              const prepared = yield* Effect.gen(function* () {
                // A running row was already sent, so recovery keeps the prompt it was sent with.
                const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
                const snapshot = yield* decodePendingTask(entry.task_json);
                // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
                const task =
                  current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                    ? { ...snapshot, prompt: current.prompt }
                    : snapshot;
                const request = yield* decodePendingRequest(entry.request_json);
                const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
                return {
                  task,
                  taskJson: task === snapshot ? null : yield* encodePendingTask(task),
                  rendered: renderWebhookPrompt(task.prompt, request, frameId),
                };
              }).pipe(Effect.exit);
              if (Exit.isFailure(prepared)) {
                if (Cause.hasInterruptsOnly(prepared.cause))
                  return yield* Effect.failCause(prepared.cause);
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The pending webhook payload could not be prepared.",
                );
                yield* releaseFailedDelivery(entry.delivery_id);
                yield* remove;
                continue;
              }
              const { task, taskJson, rendered } = prepared.value;
              if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                yield* markDeliveryFailed(entry.delivery_id, PROMPT_TOO_LONG);
                yield* releaseFailedDelivery(entry.delivery_id);
              } else {
                if (taskJson !== null)
                  yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = ${taskJson} WHERE delivery_id = ${entry.delivery_id}`;
                yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(rendered.prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
                const deliveryOutcome = yield* runWebhookDelivery(
                  task,
                  entry.delivery_id,
                  rendered.prompt,
                );
                if (deliveryOutcome === "stop") return;
                if (deliveryOutcome === "deferred") continue;
              }
              yield* remove;
            }
          });
          // The worker owns its reservation, so an interrupt anywhere still releases it.
          return Effect.acquireUseRelease(
            Ref.modify(pendingInFlight, (active) =>
              active.has(taskId)
                ? ([false, active] as const)
                : ([true, new Set(active).add(taskId)] as const),
            ),
            (reserved) =>
              reserved
                ? webhookPermit(taskId).pipe(
                    Effect.flatMap((permit) => dispatch.pipe(permit.withPermits(1))),
                    Effect.catch((cause) =>
                      Effect.logWarning("Pending webhook dispatch failed", { cause }),
                    ),
                    Effect.withSpan("ScheduledTaskService.dispatchPendingWebhook", {
                      root: true,
                    }),
                  )
                : Effect.void,
            (reserved) =>
              reserved
                ? Ref.update(pendingInFlight, (active) => {
                    const next = new Set(active);
                    next.delete(taskId);
                    return next;
                  })
                : Effect.void,
          ).pipe(Effect.forkIn(serviceScope));
        },
        { discard: true },
      );
    });
    yield* scheduler.register("webhook-coalescing", dispatchPending());

    const listRuns: ScheduledTaskService["Service"]["listRuns"] = Effect.fn(
      "ScheduledTaskService.listRuns",
    )(function* (input) {
      const limit = Math.min(
        RUN_HISTORY_RETENTION,
        Math.max(1, input.limit ?? DEFAULT_RUN_HISTORY_LIMIT),
      );
      const rows = yield* sql<ScheduledTaskRunRow>`
        SELECT
          id,
          task_id,
          fire_key,
          trigger,
          started_at,
          completed_at,
          status,
          error,
          thread_id,
          model_route_json,
          resolved_model_selection_json,
          model_route_fallback,
          model_route_error
        FROM scheduled_task_runs
        WHERE task_id = ${input.id}
        ORDER BY started_at DESC, id DESC
        LIMIT ${limit}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not list schedule task runs.", { taskId: input.id, cause }),
        ),
      );
      const runs = yield* Effect.forEach(rows, decodeRunRow, { concurrency: 1 });
      return { runs };
    });

    const stopTimers = Effect.gen(function* () {
      // Closing the scope refuses new forks at once. Detached, because a run can ignore the interrupt.
      const closing = yield* Effect.forkDetach(Scope.close(timedRuns, Exit.void), {
        startImmediately: true,
      });
      const ended = yield* Fiber.await(closing).pipe(Effect.timeoutOption(TIMED_RUN_STOP_TIMEOUT));
      if (Option.isNone(ended)) {
        yield* Effect.logWarning("Timed runs still ending; continuing shutdown without them");
      }
    }).pipe(Effect.withSpan("ScheduledTimers.stop"));

    const service = ScheduledTaskService.of({
      list,
      find: findTask,
      findSettled,
      subscribeList,
      upsert,
      setEnabled,
      delete: deleteTask,
      deleteForThread,
      moveThreadTasks,
      runNow,
      listRuns,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
    return Context.make(ScheduledTaskService, service).pipe(
      Context.add(ScheduledTimers, ScheduledTimers.of({ stop: stopTimers })),
    );
  }),
).pipe(Layer.provide([CommandReceiptStore.layer, EventStore.layer]));
