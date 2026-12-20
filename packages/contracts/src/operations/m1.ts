import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
} from "../baseSchemas.ts";
import { OrchestrationV2RunStatus } from "../orchestrationV2.ts";
import { ProviderDriverKind } from "../providerInstance.ts";
import {
  PullRequestChecksState,
  PullRequestReviewDecision,
  PullRequestState,
} from "../pullRequest.ts";
import { RoleRoutingScopeId } from "../roleRouting.ts";
import { OperationsCoverageState, OperationsObservation, OperationsViewId } from "./common.ts";

const ProjectRef = { environmentId: EnvironmentId, projectId: ProjectId };
const ThreadRef = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
const Count = Schema.NullOr(NonNegativeInt);
const OperationsRoleScope = RoleRoutingScopeId.check(Schema.isPattern(/^(?:general|project:)/));
const Cursor = Schema.NullOr(Schema.String);
const PrKey = { host: Schema.String, repository: Schema.String, number: NonNegativeInt };
const OverviewProgress = Schema.Struct({
  pending: Count,
  running: Count,
  reviewing: Count,
  blocked: Count,
  doneInWindow: Count,
});
const LinkedPrChecksSummary = Schema.Struct({
  passing: Count,
  failing: Count,
  pending: Count,
  unknown: Count,
});
const OverviewTotals = {
  progress: Schema.NullOr(OverviewProgress),
  linkedOpenPrCount: Count,
  linkedPrChecksSummary: Schema.NullOr(LinkedPrChecksSummary),
  openDecisionCount: Count,
  deliveryIssueCount: Count,
};
const OverviewProject = Schema.Struct({
  ...ProjectRef,
  roleScope: OperationsRoleScope,
  shortName: Schema.String.check(Schema.isMaxLength(160)),
  memberProjectIds: Schema.NullOr(Schema.Array(ProjectId)),
  repos: Schema.NullOr(Schema.Array(Schema.String)),
  leadThreadId: Schema.NullOr(ThreadId),
  leadStatus: Schema.NullOr(Schema.Literals(["active", "idle", "unavailable"])),
  leadDisagreement: Schema.NullOr(
    Schema.Struct({
      registry: Schema.NullOr(ThreadId),
      projection: Schema.NullOr(ThreadId),
    }),
  ),
  ...OverviewTotals,
  ciState: Schema.Literals([
    "not_covered",
    "loading",
    "unavailable",
    "passing",
    "queued",
    "failing",
    "unknown",
  ]),
});
const OverviewFields = {
  projects: Schema.Array(OverviewProject),
  // This page is not the whole list.
  truncated: Schema.Boolean,
  rollup: Schema.Struct({ projectCount: Count, ...OverviewTotals }),
  fieldCoverage: Schema.Struct({
    projects: OperationsCoverageState,
    leadThreadId: OperationsCoverageState,
    rolesAndMembers: OperationsCoverageState,
    repos: OperationsCoverageState,
    leadHealth: OperationsCoverageState,
    progress: OperationsCoverageState,
    linkedPrs: OperationsCoverageState,
    decisions: OperationsCoverageState,
    ci: OperationsCoverageState,
  }),
};
export const OperationsSummary = Schema.Struct({
  ...OperationsObservation.fields,
  ...OverviewFields,
});
export type OperationsSummary = typeof OperationsSummary.Type;

const Column = Schema.Literals(["pending", "running", "reviewing", "blocked", "completed"]);
const LinkedPrRef = Schema.Struct({
  ...PrKey,
  url: Schema.String,
  lastObservedHeadSha: Schema.NullOr(Schema.String),
  headObservedAt: Schema.NullOr(IsoDateTime),
  headVerification: Schema.Literals(["unknown", "last_observed"]),
  state: PullRequestState,
  isDraft: Schema.Boolean,
  reviewDecision: Schema.NullOr(PullRequestReviewDecision),
  checksState: Schema.NullOr(PullRequestChecksState),
  syncedAt: Schema.NullOr(IsoDateTime),
});
const WorkMetadata = {
  title: Schema.String,
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  taskId: Schema.optionalKey(Schema.String),
  pickId: Schema.optionalKey(Schema.String),
};
const KanbanCard = Schema.Struct({
  ...ProjectRef,
  ...WorkMetadata,
  cardKey: Schema.String,
  memberProjectId: Schema.optionalKey(ProjectId),
  attemptIndex: Schema.optionalKey(NonNegativeInt),
  column: Column,
  pendingReason: Schema.optionalKey(
    Schema.Literals([
      "queued_run",
      "claimed_not_started",
      "idle_open_pr_approved",
      "idle_open_pr_unreviewed",
      "draft_pr_idle",
      "unknown_source_state",
      "active_claim_awaiting_board_reconciliation",
    ]),
  ),
  blockerCode: Schema.optionalKey(Schema.String),
  source: Schema.Literals(["t3_projections", "t3_linked_prs", "uit_lead_boards"]),
  provider: Schema.optionalKey(ProviderDriverKind),
  prRef: Schema.optionalKey(LinkedPrRef),
  linkedPrCount: Count,
  additionalPrNumbers: Schema.optionalKey(Schema.Array(NonNegativeInt)),
  threadRef: Schema.optionalKey(ThreadRef),
  activeRunId: Schema.optionalKey(Schema.NullOr(RunId)),
  updatedAt: IsoDateTime,
});

const Page = <Item extends Schema.Top>(item: Item) =>
  Schema.Struct({
    totalCount: Count,
    nextCursor: Cursor,
    // This page is not the whole list.
    truncated: Schema.Boolean,
    items: Schema.Array(item),
  });

const Worker = Schema.Struct({
  ...ProjectRef,
  ...WorkMetadata,
  threadId: ThreadId,
  parentThreadId: Schema.optionalKey(ThreadId),
  activeRunId: Schema.NullOr(RunId),
  role: Schema.Literals(["project_lead", "subagent", "thread"]),
  provider: ProviderDriverKind,
  status: Schema.Union([OrchestrationV2RunStatus, Schema.Literal("unknown")]),
  startedAt: Schema.NullOr(IsoDateTime),
  lastActivityAt: IsoDateTime,
  pathsCount: Count,
  isRunlessNative: Schema.Boolean,
});

const Blocker = Schema.Struct({
  ...ProjectRef,
  id: Schema.String,
  severity: Schema.Literals(["critical", "high", "medium", "low"]),
  kind: Schema.Literals([
    "stale_claim",
    "failed_or_interrupted_run",
    "unresumable_pending_request",
    "pending_decision_blocking",
    "decision_delivery_issue",
    "linked_pr_checks_failed",
    "lead_health",
  ]),
  coverage: OperationsCoverageState,
  title: Schema.String,
  reasonCode: Schema.String,
  remedyCode: Schema.String,
  observedAt: IsoDateTime,
  target: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("thread"), ...ThreadRef.fields }),
    Schema.Struct({
      kind: Schema.Literal("pr"),
      environmentId: EnvironmentId,
      ...PrKey,
      url: Schema.String,
    }),
    Schema.Struct({
      kind: Schema.Literal("roles"),
      environmentId: EnvironmentId,
      roleScope: OperationsRoleScope,
    }),
  ]),
});

export const OperationsViewResult = Schema.Union([
  Schema.TaggedStruct("overview", OperationsSummary.fields),
  Schema.TaggedStruct("kanban", {
    ...OperationsObservation.fields,
    columns: Schema.Record(Column, Page(KanbanCard)),
  }),
  Schema.TaggedStruct("kanbanColumn", {
    ...OperationsObservation.fields,
    column: Column,
    ...Page(KanbanCard).fields,
  }),
  // Clients ignore sources on cursorMismatch.
  Schema.TaggedStruct("cursorMismatch", {
    ...OperationsObservation.fields,
    view: OperationsViewId,
  }),
  Schema.TaggedStruct("workers", { ...OperationsObservation.fields, ...Page(Worker).fields }),
  Schema.TaggedStruct("blockers", { ...OperationsObservation.fields, ...Page(Blocker).fields }),
  Schema.TaggedStruct("unavailable", {
    ...OperationsObservation.fields,
    view: OperationsViewId,
    reason: Schema.Literals(["not_implemented", "source_unavailable"]),
  }),
]);
export type OperationsViewResult = typeof OperationsViewResult.Type;

export const OperationsStreamEvent = Schema.Union([
  Schema.TaggedStruct("hello", {
    ...OperationsObservation.fields,
    viewCounts: Schema.Struct({ overview: Count }),
  }),
  Schema.TaggedStruct("update", {
    revision: NonNegativeInt,
  }),
]);
export type OperationsStreamEvent = typeof OperationsStreamEvent.Type;
