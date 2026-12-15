import { assert, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { checkTrialConfig } from "./OpenCodeTrialConfig.ts";

const flash = "opencode-go/deepseek-v4.1-flash";
const arm = {
  model: flash,
  enabled: true,
  categories: {
    research: {
      enabled: true,
      variant: "low",
      retryVariant: null,
      assignmentMode: "shadow",
      sampleRate: 0.5,
      maxSameArmRetries: 0,
      dailyCap: 2,
    },
  },
};
const config = {
  schema: 1,
  enabled: true,
  killSwitch: false,
  trialEpoch: "2026-12-w1",
  enrolledProjects: ["project"],
  allowGeneral: false,
  monthlyHeadroomStopPct: 85,
  peakWindowsEt: [],
  extraProtectedPathGlobs: ["extras/**/private.txt"],
  arms: { flash: arm },
};

it("requires a configured arm whose name and model match the G3 safeguard", () => {
  assert.deepStrictEqual(
    Result.getOrThrow(checkTrialConfig(config, flash)).extraProtectedPathGlobs,
    config.extraProtectedPathGlobs,
  );
  assert.deepStrictEqual(
    checkTrialConfig(config, "opencode-go/kimi-k3.1-pro"),
    Result.fail("model-not-admitted"),
  );
  for (const invalid of [
    {},
    { ...config, schema: 2 },
    { ...config, enabled: "true" },
    { ...config, arms: { flash: { ...arm, enabled: "true" } } },
    { ...config, unexpected: true },
    {
      ...config,
      arms: {
        flash: arm,
        kimi: { ...arm, unexpected: true, model: "opencode-go/kimi-k3.1-pro", categories: {} },
      },
    },
    { ...config, arms: { flash: { ...arm, model: `${flash}-free` } } },
    { ...config, arms: { flash: { ...arm, model: "opencode/deepseek-v4.1-flash" } } },
    {
      ...config,
      arms: {
        flash: {
          ...arm,
          categories: { research: { ...arm.categories.research, unexpected: true } },
        },
      },
    },
  ]) {
    assert.deepStrictEqual(checkTrialConfig(invalid, flash), Result.fail("invalid-config"));
  }
});

it.each([
  { name: "an unknown arm", id: "unknown", model: flash },
  { name: "a known arm with a different model", id: "flash", model: "opencode-go/kimi-k3.1-pro" },
])("rejects $name even when the requested model matches the config", ({ id, model }) => {
  const candidate = { ...config, arms: { [id]: { ...arm, model } } };
  assert.deepStrictEqual(checkTrialConfig(candidate, model), Result.fail("invalid-config"));
});

it("reports a fixed reason when configuration is unavailable, disabled, or does not admit the model", () => {
  for (const [candidate, reason] of [
    [null, "config-unavailable"],
    [{ ...config, enabled: false }, "trials-disabled"],
    [{ ...config, killSwitch: true }, "kill-switch"],
    [{ ...config, arms: {} }, "model-not-admitted"],
    [{ ...config, arms: { flash: { ...arm, enabled: false } } }, "model-not-admitted"],
    [{ ...config, arms: { flash: { ...arm, categories: {} } } }, "model-not-admitted"],
  ] as const) {
    const result = checkTrialConfig(candidate, flash);
    assert(Result.isFailure(result));
    assert.strictEqual(result.failure, reason);
  }
});

it("recognizes the v4-pro arm but refuses a trial even when it is enabled", () => {
  const model = "opencode-go/deepseek-v4-pro";
  const v4 = {
    model,
    enabled: true,
    categories: { "complex-research": { ...arm.categories.research, variant: "high" } },
  };
  const configured = { ...config, arms: { flash: arm, "v4-pro": v4 } };
  assert.isTrue(Result.isSuccess(checkTrialConfig(configured, flash)));
  assert.deepStrictEqual(checkTrialConfig(configured, model), Result.fail("model-not-admitted"));
});
