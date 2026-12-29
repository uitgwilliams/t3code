import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt } from "../baseSchemas.ts";

export const OPERATIONS_FEED_SCHEMA = "uit.desk.feed.v1" as const;

const FeedRowFields = {
  // Row ids can change between reads; never store them.
  id: Schema.String,
  project: Schema.String,
  // Plain string: the source may add kinds.
  kind: Schema.String,
  summary: Schema.String,
  // null means unknown.
  link: Schema.NullOr(Schema.String),
  lastVerifiedLink: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
};

export const OperationsFeedNeedsYouRow = Schema.Struct({
  ...FeedRowFields,
  openedAt: Schema.NullOr(IsoDateTime),
  ageSeconds: Schema.NullOr(NonNegativeInt),
  historical: Schema.optionalKey(Schema.Boolean),
});
export type OperationsFeedNeedsYouRow = typeof OperationsFeedNeedsYouRow.Type;

export const OperationsFeedRunningRow = Schema.Struct({
  ...FeedRowFields,
  startedAt: Schema.NullOr(IsoDateTime),
});
export type OperationsFeedRunningRow = typeof OperationsFeedRunningRow.Type;

export const OperationsFeedBlockedRow = Schema.Struct({
  ...FeedRowFields,
  // Plain string: the source may add reason kinds.
  reasonKind: Schema.String,
  reason: Schema.String,
  // null means unknown.
  waitingUntil: Schema.NullOr(Schema.String),
});
export type OperationsFeedBlockedRow = typeof OperationsFeedBlockedRow.Type;

export const OperationsFeedFinishedRow = Schema.Struct({
  ...FeedRowFields,
  finishedAt: Schema.NullOr(IsoDateTime),
  // Plain string: the source may add results.
  result: Schema.String,
});
export type OperationsFeedFinishedRow = typeof OperationsFeedFinishedRow.Type;

export const OperationsFeed = Schema.Struct({
  schema: Schema.Literal(OPERATIONS_FEED_SCHEMA),
  complete: Schema.Boolean,
  contentHash: Schema.String,
  sections: Schema.Struct({
    "Needs you": Schema.Array(OperationsFeedNeedsYouRow),
    Running: Schema.Array(OperationsFeedRunningRow),
    Blocked: Schema.Array(OperationsFeedBlockedRow),
    Finished: Schema.Array(OperationsFeedFinishedRow),
  }),
  sectionComplete: Schema.Struct({
    "Needs you": Schema.Boolean,
    Running: Schema.Boolean,
    Blocked: Schema.Boolean,
    Finished: Schema.Boolean,
  }),
  sectionUnavailable: Schema.Struct({
    "Needs you": Schema.Array(Schema.String),
    Running: Schema.Array(Schema.String),
    Blocked: Schema.Array(Schema.String),
    Finished: Schema.Array(Schema.String),
  }),
});
export type OperationsFeed = typeof OperationsFeed.Type;

export const OperationsFeedEvent = Schema.Union([
  Schema.TaggedStruct("feed", {
    feed: OperationsFeed,
    checkedAt: IsoDateTime,
  }),
  // The feed was read again and had not changed.
  Schema.TaggedStruct("checked", {
    checkedAt: IsoDateTime,
  }),
  Schema.TaggedStruct("failed", {
    reason: Schema.Literals(["not_available", "unsupported_format", "read_failed"]),
    attemptedAt: IsoDateTime,
  }),
]);
export type OperationsFeedEvent = typeof OperationsFeedEvent.Type;
