import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { SWITCH_COMMAND_ID_PREFIX } from "../orchestration-v2/SwitchFence.ts";
import { DeskError } from "./DeskError.ts";
import type * as DeskFence from "./DeskFence.ts";

export const deskDispatchCommandPolicy = {
  "thread.stop": "control",
  "thread.create": "create",
  "thread.archive": "thread",
  "thread.guest-share.close": "thread",
  "thread.guest-message.dismiss": "thread",
  "thread.unarchive": "thread",
  "thread.delete": "family",
  "thread.settle": "thread",
  "thread.auto-settle": "thread",
  "thread.unsettle": "thread",
  "thread.snooze": "thread",
  "thread.unsnooze": "thread",
  "thread.auto-settle.set": "thread",
  "thread.pin": "thread",
  "thread.unpin": "thread",
  "thread.tag.set": "thread",
  "thread.group.set": "thread",
  "thread.tool-overrides.set": "thread",
  "thread.pin.reorder": "thread",
  "thread.active.reorder": "thread",
  "thread.visit": "thread",
  "thread.mark-unread": "thread",
  "thread.metadata.update": "thread",
  "thread.pull-request.link": "thread",
  "thread.pull-request.unlink": "thread",
  "thread.pull-request-link.sync": "thread",
  "thread.issue.link": "project",
  "thread.issue.unlink": "thread",
  "thread.pull-request.watch": "thread",
  "thread.pull-request.sync": "project",
  "thread.title.regeneration.complete": "thread",
  "thread.runtime-mode.set": "thread",
  "thread.interaction-mode.set": "thread",
  "thread.model-selection.set": "thread",
  "provider-session.detach": "thread",
  "message.dispatch": "message",
  "prepared-run.release": "thread",
  "notification.delivery.accept": "thread",
  "prepared-run.progress": "thread",
  "prepared-run.fail": "thread",
  "prepared-run.retry": "thread",
  "subagent.stop": "thread",
  "run.interrupt": "control",
  "queued-message.promote-to-steer": "thread",
  "queue.resume": "thread",
  "queued-run.start": "thread",
  "queued-run.reorder": "thread",
  "queued-run.cancel": "control",
  "queued-run.edit": "thread",
  "runtime-request.respond": "thread",
  "thread.user-input.dismiss": "control",
  "checkpoint.rollback": "thread",
  "thread.fork": "fork",
  "thread.merge_back": "pair",
  "delegated_task.request": "thread",
  "delegated_task.wake-policy": "thread",
  "delegated_task.completion-delivery.acknowledge": "thread",
  "delegated_task.completion-delivery.dispose": "thread",
  "thread.created.record": "pair",
  "provider.switch": "thread",
} as const satisfies Record<OrchestrationV2Command["type"], string>;

const refusal = () => new DeskError({ code: "desk_intake_refused" });

const controlKeys = {
  "thread.stop": [],
  "run.interrupt": ["runId"],
  "queued-run.cancel": ["runId"],
  "thread.user-input.dismiss": ["requestId"],
} as const;

export function hasUnexpectedDeskControlFields(payload: object, type: string) {
  if (!Object.hasOwn(controlKeys, type)) return false;
  const fields: readonly string[] = controlKeys[type as keyof typeof controlKeys];
  return Object.keys(payload).some(
    (key) => !["type", "threadId", "commandId", "shownDeskGeneration", ...fields].includes(key),
  );
}

const protocolId = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;

export const admit = Effect.fn("DeskDispatchPolicy.admit")(function* (
  fence: DeskFence.DeskFence["Service"],
  command: OrchestrationV2Command,
  verifiedHuman: boolean,
) {
  if (!fence.intakeArmed) return;
  if (!Object.hasOwn(deskDispatchCommandPolicy, command.type)) return yield* refusal();
  const kind = deskDispatchCommandPolicy[command.type];
  const sql = yield* SqlClient.SqlClient;
  const targets: Array<{ id: ThreadId; project?: ProjectId; newThread?: boolean }> = [];
  if ("threadId" in command) {
    targets.push({
      id: command.threadId,
      ...("projectId" in command ? { project: command.projectId } : {}),
      ...(kind === "create" ? { newThread: true } : {}),
    });
  }
  if ("parentThreadId" in command) targets.push({ id: command.parentThreadId });
  if ("sourceThreadId" in command) targets.push({ id: command.sourceThreadId });
  if ("targetThreadId" in command) {
    targets.push({ id: command.targetThreadId, ...(kind === "fork" ? { newThread: true } : {}) });
  }
  if (command.type === "message.dispatch") {
    if (command.senderThreadId !== undefined) targets.push({ id: command.senderThreadId });
    if (command.sourcePlanRef !== undefined) targets.push({ id: command.sourcePlanRef.threadId });
  }
  if (command.type === "thread.create" && command.initialMessage?.senderThreadId !== undefined) {
    targets.push({ id: command.initialMessage.senderThreadId });
  }
  if (targets.length === 0) return yield* refusal();
  if (kind === "family") {
    const children = yield* sql<{ readonly id: ThreadId }>`
      WITH RECURSIVE descendants(id) AS (
        VALUES (${targets[0]!.id})
        UNION
        SELECT t.thread_id FROM orchestration_v2_projection_threads t
          JOIN descendants d ON json_extract(t.payload_json, '$.lineage.parentThreadId') = d.id
      )
      SELECT id FROM descendants
    `.pipe(Effect.mapError(refusal));
    for (const { id } of children) targets.push({ id });
  }
  let protectedTarget = false;
  for (const { id, project, newThread } of targets) {
    if ((yield* fence.resolveThread(id, project, newThread)) === "protected") {
      protectedTarget = true;
    }
  }
  if (!protectedTarget) return;
  if (
    !verifiedHuman ||
    !("threadId" in command) ||
    !("shownDeskGeneration" in command) ||
    typeof command.shownDeskGeneration !== "number" ||
    kind !== "control" ||
    ("deskIntakeUnexpectedFields" in command && command.deskIntakeUnexpectedFields === true) ||
    hasUnexpectedDeskControlFields(command, command.type) ||
    !protocolId.test(command.threadId) ||
    !protocolId.test(command.commandId) ||
    command.commandId.startsWith(SWITCH_COMMAND_ID_PREFIX)
  )
    return yield* refusal();

  if (command.type === "run.interrupt" || command.type === "queued-run.cancel") {
    if (!protocolId.test(command.runId)) return yield* refusal();
    const [run] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE run_id = ${command.runId} AND thread_id = ${command.threadId}
    `.pipe(Effect.mapError(refusal));
    if (run === undefined) return yield* refusal();
  }
  if (command.type === "thread.user-input.dismiss") {
    if (!protocolId.test(command.requestId)) return yield* refusal();
    const [request] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runtime_requests r
      JOIN orchestration_v2_projection_provider_turns t ON t.provider_turn_id = r.provider_turn_id
      WHERE r.runtime_request_id = ${command.requestId} AND r.thread_id = ${command.threadId}
        AND t.thread_id = r.thread_id
    `.pipe(Effect.mapError(refusal));
    if (request === undefined) return yield* refusal();
  }

  const binding = yield* fence.read().pipe(Effect.mapError(refusal));
  if (binding.projectId === null) return yield* refusal();
  const check = fence.requireIntakeBinding({
    threadId: command.threadId,
    projectId: binding.projectId,
    generation: command.shownDeskGeneration,
  });
  yield* sql.withTransaction(check).pipe(Effect.mapError(refusal));
  return { commandId: command.commandId, check };
});
