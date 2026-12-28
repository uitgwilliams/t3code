import { assert, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { checkTrialConfig } from "./OpenCodeTrialConfig.ts";

const readMode = "opencode-trial-ro";
const writeMode = "opencode-trial-rw-sandbox";
const flash = "opencode-go/deepseek-v4.1-flash";
const arm = {
  model: flash,
  enabled: true,
  categories: {
    research: {
      enabled: true,
      variant: "low",
      retryVariant: null,
      assignmentMode: "live",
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
    Result.getOrThrow(checkTrialConfig(config, flash, "low", readMode)).extraProtectedPathGlobs,
    config.extraProtectedPathGlobs,
  );
  assert.deepStrictEqual(
    checkTrialConfig(config, "opencode-go/kimi-k3.1-pro", "low", readMode),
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
    assert.deepStrictEqual(
      checkTrialConfig(invalid, flash, "low", readMode),
      Result.fail("invalid-config"),
    );
  }
});

it.each([
  { name: "an unknown arm", id: "unknown", model: flash },
  { name: "a known arm with a different model", id: "flash", model: "opencode-go/kimi-k3.1-pro" },
])("rejects $name even when the requested model matches the config", ({ id, model }) => {
  const candidate = { ...config, arms: { [id]: { ...arm, model } } };
  assert.deepStrictEqual(
    checkTrialConfig(candidate, model, "low", readMode),
    Result.fail("invalid-config"),
  );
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
    const result = checkTrialConfig(candidate, flash, "low", readMode);
    assert(Result.isFailure(result));
    assert.strictEqual(result.failure, reason);
  }
});

it.each([
  { name: "missing", level: undefined },
  { name: "empty", level: "" },
  { name: "default", level: "default" },
  { name: "unknown", level: "ultra" },
  { name: "wrong case", level: "Low" },
  { name: "another arm's level", level: "max" },
])("refuses a $name level for an admitted model", ({ level }) => {
  const candidate = {
    ...config,
    arms: {
      flash: arm,
      kimi: {
        model: "opencode-go/kimi-k3.1-pro",
        enabled: true,
        categories: { standard: { ...arm.categories.research, variant: "max" } },
      },
    },
  };
  assert.deepStrictEqual(
    checkTrialConfig(candidate, flash, level, readMode),
    Result.fail("level-not-admitted"),
  );
});

it.each([
  { name: "a disabled category", overrides: { enabled: false } },
  { name: "a shadow category", overrides: { assignmentMode: "shadow" } },
  {
    name: "an inactive shadow-sequential category",
    overrides: { assignmentMode: "shadow-sequential", enabled: false },
  },
])("refuses a level that is only in $name", ({ overrides }) => {
  const candidate = {
    ...config,
    arms: {
      flash: {
        ...arm,
        categories: {
          ...arm.categories,
          reporting: { ...arm.categories.research, variant: "high", ...overrides },
        },
      },
    },
  };
  assert.deepStrictEqual(
    checkTrialConfig(candidate, flash, "high", readMode),
    Result.fail("level-not-admitted"),
  );
});

it("preserves the invalid-config refusal for an enabled shadow-sequential category", () => {
  const candidate = {
    ...config,
    arms: {
      flash: {
        ...arm,
        categories: {
          ...arm.categories,
          reporting: {
            ...arm.categories.research,
            variant: "high",
            assignmentMode: "shadow-sequential",
          },
        },
      },
    },
  };
  assert.deepStrictEqual(
    checkTrialConfig(candidate, flash, "high", readMode),
    Result.fail("invalid-config"),
  );
});

it("requires a live write category at the exact level and preserves read admission", () => {
  const candidate = {
    ...config,
    arms: {
      flash: {
        ...arm,
        categories: {
          ...arm.categories,
          routine: {
            ...arm.categories.research,
            variant: "high",
            retryVariant: "max",
            maxSameArmRetries: 1,
          },
        },
      },
    },
  };
  assert.isTrue(Result.isSuccess(checkTrialConfig(candidate, flash, "low", readMode)));
  assert.isTrue(Result.isSuccess(checkTrialConfig(candidate, flash, "high", readMode)));
  assert.isTrue(Result.isSuccess(checkTrialConfig(candidate, flash, "high", writeMode)));
  assert.deepStrictEqual(
    checkTrialConfig(candidate, flash, "low", writeMode),
    Result.fail("mode-not-admitted"),
  );
  assert.deepStrictEqual(
    checkTrialConfig(candidate, flash, "max", writeMode),
    Result.fail("level-not-admitted"),
  );
});

it("refuses a write trial when only a read category is live", () => {
  assert.deepStrictEqual(
    checkTrialConfig(config, flash, "low", writeMode),
    Result.fail("mode-not-admitted"),
  );
});

it.each([
  {
    name: "its arm is off",
    armEnabled: false,
    category: arm.categories.research,
    reason: "model-not-admitted",
  },
  {
    name: "its category is disabled",
    armEnabled: true,
    category: { ...arm.categories.research, enabled: false },
    reason: "model-not-admitted",
  },
  {
    name: "its category is in shadow",
    armEnabled: true,
    category: { ...arm.categories.research, assignmentMode: "shadow" },
    reason: "invalid-config",
  },
])("refuses a write trial when $name", ({ armEnabled, category, reason }) => {
  const candidate = {
    ...config,
    arms: { flash: { ...arm, enabled: armEnabled, categories: { routine: category } } },
  };
  const result = checkTrialConfig(candidate, flash, "low", writeMode);
  assert(Result.isFailure(result));
  assert.strictEqual(result.failure, reason);
});

it("refuses unknown modes after validating the configuration", () => {
  assert.deepStrictEqual(
    checkTrialConfig(config, flash, "low", "unknown"),
    Result.fail("mode-not-admitted"),
  );
  assert.deepStrictEqual(
    checkTrialConfig({ ...config, extraProtectedPathGlobs: ["../bad"] }, flash, "low", "unknown"),
    Result.fail("invalid-config"),
  );
});

it.each([
  { id: "v4-pro", model: "opencode-go/deepseek-v4-pro" },
  { id: "unknown", model: flash },
])("turns the entire file off when even a disabled $id arm is present", ({ id, model }) => {
  const refusedArm = {
    model,
    enabled: false,
    categories: { "complex-research": { ...arm.categories.research, variant: "high" } },
  };
  const configured = { ...config, arms: { flash: arm, [id]: refusedArm } };
  assert.deepStrictEqual(
    checkTrialConfig(configured, flash, "low", readMode),
    Result.fail("invalid-config"),
  );
  assert.deepStrictEqual(
    checkTrialConfig(configured, model, "low", readMode),
    Result.fail("invalid-config"),
  );
});

it("validates optional binary pinning and keeps absent binary behavior unchanged", () => {
  const validSha256 = "0123456789abcdef".repeat(4);
  const validBinary = { path: "/opt/opencode/bin/opencode", sha256: validSha256 };

  assert.strictEqual(
    Result.getOrThrow(checkTrialConfig(config, flash, "low", readMode)).binary,
    undefined,
  );
  assert.deepStrictEqual(
    Result.getOrThrow(checkTrialConfig({ ...config, binary: validBinary }, flash, "low", readMode))
      .binary,
    validBinary,
  );

  for (const invalidBinary of [
    null,
    undefined,
    {},
    { path: validBinary.path },
    { sha256: validSha256 },
    { ...validBinary, extra: true },
    // Bad paths (empty, root, relative, trailing slash, unnormalized, control chars, whitespace)
    { path: "", sha256: validSha256 },
    { path: "/", sha256: validSha256 },
    { path: "opencode", sha256: validSha256 },
    { path: "./opencode", sha256: validSha256 },
    { path: "../opencode", sha256: validSha256 },
    { path: "~/bin/opencode", sha256: validSha256 },
    { path: "/opt/opencode/", sha256: validSha256 },
    { path: "//opt/opencode", sha256: validSha256 },
    { path: "/opt//opencode", sha256: validSha256 },
    { path: "/opt/./opencode", sha256: validSha256 },
    { path: "/opt/../opencode", sha256: validSha256 },
    { path: "/opt/opencode/.", sha256: validSha256 },
    { path: "/opt/opencode/..", sha256: validSha256 },
    { path: "/opt/opencode\0", sha256: validSha256 },
    { path: "/opt/opencode\n", sha256: validSha256 },
    { path: " /opt/opencode", sha256: validSha256 },
    { path: "/opt/opencode ", sha256: validSha256 },
    // Bad hashes (empty, wrong length, uppercase, non-hex, prefixed)
    { path: validBinary.path, sha256: "" },
    { path: validBinary.path, sha256: "a".repeat(63) },
    { path: validBinary.path, sha256: "a".repeat(65) },
    { path: validBinary.path, sha256: "A".repeat(64) },
    { path: validBinary.path, sha256: `${"a".repeat(63)}g` },
    { path: validBinary.path, sha256: `sha256:${validSha256}` },
  ]) {
    assert.deepStrictEqual(
      checkTrialConfig({ ...config, binary: invalidBinary }, flash, "low", readMode),
      Result.fail("invalid-config"),
      `Expected invalid-config for binary=${JSON.stringify(invalidBinary)}`,
    );
  }
});
