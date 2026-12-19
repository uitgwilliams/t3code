import * as Schema from "effect/Schema";

export class DeskError extends Schema.TaggedError<DeskError>()("DeskError", {
  cause: Schema.optionalKey(Schema.Defect()),
  code: Schema.Literals([
    "invalid_request",
    "desk_fence_unavailable",
    "desk_intake_refused",
    "desk_fence_reset_detected",
    "desk_generation_mismatch",
    "retired_desk_thread",
    "reservation_grant_denied",
    "reservation_purged",
    "reservation_not_found",
    "handoff_key_conflict",
    "handoff_key_immutable",
    "storage_error",
  ]),
}) {
  override get message() {
    return this.code;
  }
}
