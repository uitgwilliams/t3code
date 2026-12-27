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
  assert.deepStrictEqual(checkTrialConfig(configured, flash), Result.fail("invalid-config"));
  assert.deepStrictEqual(checkTrialConfig(configured, model), Result.fail("invalid-config"));
});

it("validates optional binary pinning and keeps absent binary behavior unchanged", () => {
  const validSha256 = "0123456789abcdef".repeat(4);
  const validBinary = { path: "/opt/opencode/bin/opencode", sha256: validSha256 };

  assert.strictEqual(Result.getOrThrow(checkTrialConfig(config, flash)).binary, undefined);
  assert.deepStrictEqual(
    Result.getOrThrow(checkTrialConfig({ ...config, binary: validBinary }, flash)).binary,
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
      checkTrialConfig({ ...config, binary: invalidBinary }, flash),
      Result.fail("invalid-config"),
      `Expected invalid-config for binary=${JSON.stringify(invalidBinary)}`,
    );
  }
});
