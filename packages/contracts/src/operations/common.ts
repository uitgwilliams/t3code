import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

export const OperationsSourceId = Schema.Literals([
  "t3_projections",
  "t3_linked_prs",
  "uit_lead_boards",
  "github_actions_ci",
  "router_feed",
  "merge_gate",
  "release_receipts",
  "t3_provider_quota",
]);
export type OperationsSourceId = typeof OperationsSourceId.Type;

export const OperationsViewId = Schema.Literals([
  "overview",
  "kanban",
  "workers",
  "blockers",
  "pipeline",
  "decisions",
  "efficiency",
  "timeline",
]);
export type OperationsViewId = typeof OperationsViewId.Type;

export const OperationsCoverageState = Schema.Literals([
  "covered",
  "linked_only",
  "partial",
  "not_covered",
  "unavailable",
]);
export type OperationsCoverageState = typeof OperationsCoverageState.Type;

export const OperationsCapabilities = Schema.Struct({
  read: Schema.Boolean,
  views: ForwardCompatibleArray(OperationsViewId),
  hostSourcesConfigured: Schema.Boolean,
  hostSourcesAvailable: ForwardCompatibleArray(OperationsSourceId),
  interactiveActions: Schema.optionalKey(Schema.Boolean),
  feed: Schema.optionalKey(Schema.Boolean),
});
export type OperationsCapabilities = typeof OperationsCapabilities.Type;

export const SourceFreshnessEntry = Schema.Struct({
  sourceId: OperationsSourceId,
  scopeKey: Schema.optionalKey(Schema.String),
  availability: Schema.Literals([
    "available",
    "not_configured_on_environment",
    "permission_denied",
    "disabled_pending_contract",
    "error",
  ]),
  state: Schema.Literals(["live", "fresh", "aging", "stale", "degraded", "unavailable"]),
  coverage: OperationsCoverageState,
  lastSuccessAt: Schema.NullOr(IsoDateTime),
  lastAttemptAt: Schema.NullOr(IsoDateTime),
  lastEventAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  consecutiveFailures: NonNegativeInt,
  lastErrorCode: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});
export type SourceFreshnessEntry = typeof SourceFreshnessEntry.Type;

export const OperationsSummaryInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  window: Schema.optionalKey(Schema.Literals(["24h", "7d"])),
});
export type OperationsSummaryInput = typeof OperationsSummaryInput.Type;

export const OPERATIONS_CURSOR_MAX_LENGTH = 1024;

export const OperationsViewInput = Schema.Struct({
  ...OperationsSummaryInput.fields,
  view: OperationsViewId,
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(OPERATIONS_CURSOR_MAX_LENGTH))),
});
export type OperationsViewInput = typeof OperationsViewInput.Type;

export const OperationsSubscribeInput = Schema.Struct({
  ...OperationsSummaryInput.fields,
  updates: Schema.optionalKey(Schema.Boolean),
});
export type OperationsSubscribeInput = typeof OperationsSubscribeInput.Type;

export const OperationsObservation = Schema.Struct({
  revision: NonNegativeInt,
  sources: Schema.Array(SourceFreshnessEntry),
});
