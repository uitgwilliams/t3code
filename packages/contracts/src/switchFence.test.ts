import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { SwitchApplyInput, SwitchReceipt, SwitchRejectionReason } from "./switchFence.ts";

const decodeApplyInput = Schema.decodeUnknownEffect(SwitchApplyInput);
const encodeApplyInput = Schema.encodeUnknownEffect(SwitchApplyInput);
const decodeRejectionReason = Schema.decodeUnknownEffect(SwitchRejectionReason);
const decodeReceipt = Schema.decodeUnknownEffect(SwitchReceipt);

it.effect("decodes legacy #155 SwitchApplyInput without options or expectedSelectionSequence", () =>
  Effect.gen(function* () {
    const decoded = yield* decodeApplyInput({
      requestId: "legacy-req",
      threadId: "thread-1",
      expected: { instanceId: "codex", model: "gpt-6.3-astra" },
      generation: 0,
      target: { instanceId: "antigravity", model: "gemini-4-neon" },
    });
    assert.strictEqual(decoded.expected.instanceId, ProviderInstanceId.make("codex"));
    assert.strictEqual(decoded.expected.model, "gpt-6.3-astra");
    assert.isUndefined(Reflect.get(decoded.expected, "options"));
    assert.isUndefined(Reflect.get(decoded, "expectedSelectionSequence"));
    const encoded = yield* encodeApplyInput(decoded);
    assert.isUndefined(Reflect.get(encoded, "expectedSelectionSequence"));
    assert.isUndefined(Reflect.get(encoded.expected, "options"));
  }),
);

it.effect(
  "decodes full-selection SwitchApplyInput with array, map, or empty options and selection sequence",
  () =>
    Effect.gen(function* () {
      const fromMap = yield* decodeApplyInput({
        requestId: "full-map",
        threadId: "thread-1",
        expected: {
          instanceId: "codex",
          model: "gpt-6.3-astra",
          options: { reasoningEffort: "medium", fastMode: false },
        },
        expectedSelectionSequence: 7,
        generation: 1,
        target: {
          instanceId: "antigravity",
          model: "gemini-4-neon",
          options: { thought_level: "medium" },
        },
      });
      assert.deepStrictEqual(Reflect.get(fromMap.expected, "options"), [
        { id: "reasoningEffort", value: "medium" },
        { id: "fastMode", value: false },
      ]);
      assert.strictEqual(Reflect.get(fromMap, "expectedSelectionSequence"), 7);

      const fromNull = yield* decodeApplyInput({
        requestId: "full-null",
        threadId: "thread-1",
        expected: { instanceId: "codex", model: "gpt-6.3-astra", options: null },
        generation: 1,
        target: { instanceId: "antigravity", model: "gemini-4-neon" },
      });
      assert.deepStrictEqual(Reflect.get(fromNull.expected, "options"), []);
    }),
);

it.effect(
  "accepts selection_sequence_mismatch and decodes applied receipts with or without selectionSequence",
  () =>
    Effect.gen(function* () {
      assert.strictEqual<string>(
        yield* decodeRejectionReason("selection_sequence_mismatch"),
        "selection_sequence_mismatch",
      );
      const base = {
        state: "applied" as const,
        requestId: "req-1",
        threadId: ThreadId.make("thread-1"),
        previous: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" },
        selection: { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" },
        generation: 1,
        sequence: 12,
        decidedAt: "2026-12-16T19:00:00.000Z",
      };
      const legacy = yield* decodeReceipt(base);
      assert.strictEqual(legacy.state, "applied");
      const extended = yield* decodeReceipt({ ...base, selectionSequence: 12 });
      assert.strictEqual(extended.state, "applied");
      if (extended.state === "applied") {
        assert.strictEqual(Reflect.get(extended, "selectionSequence"), 12);
      }
    }),
);
