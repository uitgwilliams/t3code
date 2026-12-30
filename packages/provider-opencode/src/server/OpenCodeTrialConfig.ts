import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const OPENCODE_TRIAL_GO_API_KEY = "OPENCODE_TRIAL_GO_API_KEY";

export function withoutTrialGoCredential(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(
      ([name]) => name.toUpperCase() !== OPENCODE_TRIAL_GO_API_KEY,
    ),
  );
}

const TrialCategory = Schema.Struct({
  enabled: Schema.Boolean,
  variant: Schema.Literals(["low", "high", "max"]),
  retryVariant: Schema.NullOr(Schema.Literals(["low", "high", "max"])),
  assignmentMode: Schema.Literals(["live", "shadow", "shadow-sequential"]),
  sampleRate: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  maxSameArmRetries: Schema.Literals([0, 1]),
  dailyCap: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

const trialArm = (model: string, categories: ReadonlyArray<string>) =>
  Schema.Struct({
    model: Schema.Literal(model),
    enabled: Schema.Boolean,
    categories: Schema.Record(Schema.String, TrialCategory).check(
      Schema.makeFilter((cells) => Object.keys(cells).every((name) => categories.includes(name))),
    ),
  });

const advanced = [
  "standard",
  "complex-research",
  "complex-build",
  "advisory-review",
  "result-verification",
];
const isNormalizedAbsolutePath = (value: string): boolean =>
  value.startsWith("/") &&
  !value.endsWith("/") &&
  value.trim() === value &&
  !/\p{Cc}/u.test(value) &&
  value
    .slice(1)
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");

const OpenCodeTrialBinary = Schema.Struct({
  path: Schema.String.check(Schema.makeFilter(isNormalizedAbsolutePath)),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});

export type OpenCodeTrialBinary = typeof OpenCodeTrialBinary.Type;

const OpenCodeTrialConfig = Schema.Struct({
  schema: Schema.Literal(1),
  enabled: Schema.Boolean,
  killSwitch: Schema.Boolean,
  trialEpoch: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)),
  enrolledProjects: Schema.Array(
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9:%._-]*$/)),
  ),
  allowGeneral: Schema.Boolean,
  monthlyHeadroomStopPct: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  peakWindowsEt: Schema.Array(
    Schema.Struct({
      days: Schema.NonEmptyArray(
        Schema.Literals(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]),
      ),
      startHour: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 })),
      endHour: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 })),
    }),
  ),
  extraProtectedPathGlobs: Schema.Array(Schema.String),
  binary: Schema.optionalKey(OpenCodeTrialBinary),
  arms: Schema.Struct({
    flash: Schema.optionalKey(
      trialArm("opencode-go/deepseek-v4.1-flash", [
        "mechanical",
        "routine",
        "research",
        "documentation",
        "log-analysis",
        "reporting",
        "test-gen",
      ]),
    ),
    kimi: Schema.optionalKey(trialArm("opencode-go/kimi-k3.1-pro", advanced)),
    "v4-pro": Schema.optionalKey(trialArm("opencode-go/deepseek-v4-pro", advanced)),
  }),
});

const decode = Schema.decodeUnknownOption(OpenCodeTrialConfig);
const readOnly = new Set(["research", "complex-research", "log-analysis", "reporting"]);

function validGlob(glob: string): boolean {
  return glob
    .split("/")
    .every(
      (part) =>
        part !== "" &&
        part !== "." &&
        part !== ".." &&
        part.trim() === part &&
        !/[:\\\p{Cc}]/u.test(part) &&
        /^(?:[^\x5b\x5d]|\[!?[^!\x5b\x5d][^\x5b\x5d]*\])+$/u.test(part) &&
        Array.from(part.matchAll(/\[!?([^\x5d]+)\]/g)).every((group) =>
          Array.from((group[1] ?? "").toLowerCase().matchAll(/(.)-(.)/g)).every(
            ([, start, end]) => start !== undefined && end !== undefined && start <= end,
          ),
        ),
    );
}

function inspectTrialConfig(
  data: unknown,
  selection?: { readonly model: string; readonly level: string | undefined; readonly mode: string },
) {
  if (data === null) return Result.fail("config-unavailable" as const);
  const decoded = decode(data, { onExcessProperty: "error" });
  if (Option.isNone(decoded) || decoded.value.arms["v4-pro"] !== undefined)
    return Result.fail("invalid-config" as const);
  const config = decoded.value;
  if (selection !== undefined) {
    if (config.killSwitch) return Result.fail("kill-switch" as const);
    if (!config.enabled) return Result.fail("trials-disabled" as const);
  }
  if (
    new Set(config.enrolledProjects).size !== config.enrolledProjects.length ||
    new Set(config.extraProtectedPathGlobs).size !== config.extraProtectedPathGlobs.length ||
    !config.extraProtectedPathGlobs.every(validGlob) ||
    config.peakWindowsEt.some(
      ({ days, startHour, endHour }) => startHour >= endHour || new Set(days).size !== days.length,
    )
  )
    return Result.fail("invalid-config" as const);

  const liveRates = new Map<string, number>();
  let modelAdmitted = false;
  let levelAdmitted = false;
  let writeLevelAdmitted = false;
  for (const arm of Object.values(config.arms)) {
    if (arm === undefined) continue;
    for (const [name, cell] of Object.entries(arm.categories)) {
      if (cell === undefined) continue;
      if (!cell.enabled) continue;
      if (
        name === "advisory-review" ||
        name === "result-verification" ||
        cell.assignmentMode === "shadow-sequential" ||
        (cell.assignmentMode === "shadow" && !readOnly.has(name))
      )
        return Result.fail("invalid-config" as const);
      if (!arm.enabled) continue;
      if (cell.assignmentMode === "live") {
        const rate = (liveRates.get(name) ?? 0) + cell.sampleRate;
        if (rate > 1) return Result.fail("invalid-config" as const);
        liveRates.set(name, rate);
        if (arm.model === selection?.model && cell.variant === selection.level) {
          levelAdmitted = true;
          writeLevelAdmitted ||= !readOnly.has(name);
        }
      }
      modelAdmitted ||= arm.model === selection?.model;
    }
  }
  if (selection === undefined) return Result.succeed(config);
  if (!modelAdmitted) return Result.fail("model-not-admitted" as const);
  if (!levelAdmitted) return Result.fail("level-not-admitted" as const);
  if (
    selection.mode !== "opencode-trial-ro" &&
    (selection.mode !== "opencode-trial-rw-sandbox" || !writeLevelAdmitted)
  )
    return Result.fail("mode-not-admitted" as const);
  return Result.succeed(config);
}

export function checkTrialConfig(
  data: unknown,
  model: string,
  level: string | undefined,
  mode: string,
) {
  return inspectTrialConfig(data, { model, level, mode });
}

export function hasOpenCodeEnrollment(data: unknown, projectId?: string): boolean {
  const checked = inspectTrialConfig(data);
  return (
    Result.isSuccess(checked) &&
    (projectId === undefined
      ? checked.success.enrolledProjects.length > 0
      : checked.success.enrolledProjects.includes(projectId))
  );
}
