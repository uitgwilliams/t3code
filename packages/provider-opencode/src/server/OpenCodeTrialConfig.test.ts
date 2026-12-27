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
    Result.getOrThrow(checkTrialConfig(config, flash, "low")).extraProtectedPathGlobs,
    config.extraProtectedPathGlobs,
  );
  assert.deepStrictEqual(
    checkTrialConfig(config, "opencode-go/kimi-k3.1-pro", "low"),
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
    assert.deepStrictEqual(checkTrialConfig(invalid, flash, "low"), Result.fail("invalid-config"));
  }
});

it.each([
  { name: "an unknown arm", id: "unknown", model: flash },
  { name: "a known arm with a different model", id: "flash", model: "opencode-go/kimi-k3.1-pro" },
])("rejects $name even when the requested model matches the config", ({ id, model }) => {
  const candidate = { ...config, arms: { [id]: { ...arm, model } } };
  assert.deepStrictEqual(checkTrialConfig(candidate, model, "low"), Result.fail("invalid-config"));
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
    const result = checkTrialConfig(candidate, flash, "low");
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
    checkTrialConfig(candidate, flash, level),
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
    checkTrialConfig(candidate, flash, "high"),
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
  assert.deepStrictEqual(checkTrialConfig(candidate, flash, "high"), Result.fail("invalid-config"));
});

it("admits either live category's exact level and refuses a retry-only level", () => {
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
  assert.isTrue(Result.isSuccess(checkTrialConfig(candidate, flash, "low")));
  assert.isTrue(Result.isSuccess(checkTrialConfig(candidate, flash, "high")));
  assert.deepStrictEqual(
    checkTrialConfig(candidate, flash, "max"),
    Result.fail("level-not-admitted"),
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
  assert.deepStrictEqual(checkTrialConfig(configured, flash, "low"), Result.fail("invalid-config"));
  assert.deepStrictEqual(checkTrialConfig(configured, model, "low"), Result.fail("invalid-config"));
});

it("validates optional binary pinning and keeps absent binary behavior unchanged", () => {
  const validSha256 = "0123456789abcdef".repeat(4);
  const validBinary = { path: "/opt/opencode/bin/opencode", sha256: validSha256 };

  assert.strictEqual(Result.getOrThrow(checkTrialConfig(config, flash, "low")).binary, undefined);
  assert.deepStrictEqual(
    Result.getOrThrow(checkTrialConfig({ ...config, binary: validBinary }, flash, "low")).binary,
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
      checkTrialConfig({ ...config, binary: invalidBinary }, flash, "low"),
      Result.fail("invalid-config"),
      `Expected invalid-config for binary=${JSON.stringify(invalidBinary)}`,
    );
  }
});
