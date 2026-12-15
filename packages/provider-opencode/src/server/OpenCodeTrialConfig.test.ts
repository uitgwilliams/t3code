import { assert, it } from "@effect/vitest";

import { eligibleTrialConfig } from "./OpenCodeTrialConfig.ts";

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
    eligibleTrialConfig(config, flash)?.extraProtectedPathGlobs,
    config.extraProtectedPathGlobs,
  );
  assert.isNull(eligibleTrialConfig(config, "opencode-go/kimi-k3.1-pro"));
  for (const invalid of [
    null,
    {},
    { ...config, enabled: false },
    { ...config, killSwitch: true },
    { ...config, unexpected: true },
    { ...config, arms: {} },
    { ...config, arms: { flash: { ...arm, enabled: false } } },
    { ...config, arms: { flash: arm, unknown: arm } },
    {
      ...config,
      arms: {
        flash: arm,
        kimi: { ...arm, unexpected: true, model: "opencode-go/kimi-k3.1-pro", categories: {} },
      },
    },
    { ...config, arms: { flash: { ...arm, model: "opencode-go/kimi-k3.1-pro" } } },
    { ...config, arms: { flash: { ...arm, model: `${flash}-free` } } },
    { ...config, arms: { flash: { ...arm, model: "opencode/deepseek-v4.1-flash" } } },
    { ...config, arms: { flash: { ...arm, categories: {} } } },
  ]) {
    assert.isNull(eligibleTrialConfig(invalid, flash));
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
  assert.isNotNull(eligibleTrialConfig(configured, flash));
  assert.isNull(eligibleTrialConfig(configured, model));
});
