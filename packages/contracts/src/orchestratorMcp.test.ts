import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpDelegateTaskInput,
} from "./orchestratorMcp.ts";

const decode = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
const decodeShared = Schema.decodeUnknownSync(OrchestratorMcpClientRequestId);

describe("OrchestratorMcpDelegateTaskInput raw bytes and schema compatibility", () => {
  it("preserves exact task and clientRequestId bytes while shared request-id still trims", () => {
    const out = decode({ task: "Rename the label.\n", clientRequestId: " private-example-1 " });
    assert.deepStrictEqual(
      [out.task, out.clientRequestId],
      ["Rename the label.\n", " private-example-1 "],
    );
    assert.strictEqual(decodeShared("  shared-id  "), "shared-id");
  });

  it("keeps existing non-blank, length, and surrogate limits", () => {
    const maxTask = `  ${"a".repeat(120_000)}  `;
    const maxId = ` ${"x".repeat(256)} `;
    assert.strictEqual(decode({ task: maxTask }).task, maxTask);
    assert.strictEqual(decode({ task: "ok", clientRequestId: maxId }).clientRequestId, maxId);
    for (const bad of [
      { task: "   \n\t " },
      { task: "a".repeat(120_001) },
      { task: "ok", clientRequestId: "   " },
      { task: "ok", clientRequestId: "x".repeat(257) },
      { task: "ok", clientRequestId: "bad\uD800id" },
    ])
      assert.throws(() => decode(bad));
  });

  it("keeps the advertised JSON schema identical to the previous trimmed schemas", () => {
    const base = Schema.Struct({
      task: TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)),
      clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    });
    const props = (s: Schema.Top) =>
      (Schema.toJsonSchemaDocument(s).schema as { readonly properties: Record<string, unknown> })
        .properties;
    for (const map of [(s: Schema.Top) => s, Schema.toCodecJson] as const) {
      assert.deepStrictEqual(
        props(map(OrchestratorMcpDelegateTaskInput)).task,
        props(map(base)).task,
      );
      assert.deepStrictEqual(
        props(map(OrchestratorMcpDelegateTaskInput)).clientRequestId,
        props(map(base)).clientRequestId,
      );
    }
  });
});
