import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const StagedUpdate = Schema.Struct({
  version: TrimmedNonEmptyString,
  status: Schema.Literals(["downloading", "ready", "failed"]),
  percent: Schema.optionalKey(Schema.Number),
  retryAt: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});
export type StagedUpdate = typeof StagedUpdate.Type;
