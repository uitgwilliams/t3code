import * as Schema from "effect/Schema";

const HostChoice = Schema.Struct({
  alias: Schema.NullOr(Schema.String.check(Schema.isMaxLength(255))),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
});
export const MonitorConfig = Schema.Struct({
  enabled: Schema.Boolean,
  hosts: Schema.Array(HostChoice).check(Schema.isMaxLength(24)),
});
export type MonitorConfig = typeof MonitorConfig.Type;
export const MonitorOptions = Schema.Struct({
  config: MonitorConfig,
  hostname: Schema.String,
  aliases: Schema.Array(Schema.String),
  owner: Schema.Boolean,
});
export const MonitorReading = Schema.Struct({
  os: Schema.String,
  uptime: Schema.Number,
  cpu: Schema.NullOr(Schema.Number),
  memTotal: Schema.Number,
  memUsed: Schema.Number,
  diskTotal: Schema.Number,
  diskFree: Schema.Number,
});
export type MonitorReading = typeof MonitorReading.Type;
export const MonitorHost = Schema.Struct({
  ...HostChoice.fields,
  online: Schema.Boolean,
  lastSeen: Schema.NullOr(Schema.Number),
  reading: Schema.NullOr(MonitorReading),
  history: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
});
export type MonitorHost = typeof MonitorHost.Type;
const QueueJob = Schema.Struct({
  id: Schema.optionalKey(Schema.Number),
  repo: Schema.String,
  pr: Schema.NullOr(Schema.Number),
  branch: Schema.String,
  workflow: Schema.String,
  name: Schema.String,
  status: Schema.String,
  since: Schema.Number,
  estimate: Schema.NullOr(Schema.Number),
});
export const MonitorQueue = Schema.Struct({
  updated_at: Schema.Number,
  jobs: Schema.Array(QueueJob),
});
export const MonitorFrame = Schema.Struct({
  counts: Schema.Struct({ running: Schema.Number, queued: Schema.Number, over: Schema.Number }),
  updated: Schema.Number,
  hosts: Schema.Array(MonitorHost),
  queue: Schema.NullOr(MonitorQueue),
});
export type MonitorFrame = typeof MonitorFrame.Type;
export class MonitorError extends Schema.TaggedError<MonitorError>()("MonitorError", {
  message: Schema.String,
}) {}
