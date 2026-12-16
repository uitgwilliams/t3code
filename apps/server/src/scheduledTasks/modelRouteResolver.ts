import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type ModelSelection,
  type ProjectId,
  ProviderInstanceId,
  ProviderOptionSelection,
  ProviderOptionSelections,
  type ScheduledTaskId,
  type ScheduledTaskModelRoute,
  type ScheduledTaskModelRouteHoldReason,
  type ServerProvider,
  TrimmedNonEmptyString,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { createModelSelection } from "@t3tools/shared/model";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

const MODEL_ROUTE_RESOLVER_TIMEOUT_MS = 20_000;
const MODEL_ROUTE_MAX_OUTPUT_BYTES = 256 * 1024;
const FORCE_KILL_AFTER = "1 second";

class ModelRouteResolverRunError extends Schema.TaggedError<ModelRouteResolverRunError>()(
  "ModelRouteResolverRunError",
  { cause: Schema.Defect() },
) {}

const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);
const decodeModel = Schema.decodeUnknownOption(TrimmedNonEmptyString);
const decodeOptionSelectionArray = Schema.decodeUnknownOption(
  Schema.Array(ProviderOptionSelection),
);
const decodeOptionSelectionRecord = Schema.decodeUnknownOption(ProviderOptionSelections);

export interface ScheduledTaskModelRouteResolution {
  readonly modelRoute: ScheduledTaskModelRoute | null;
  readonly resolvedModelSelection: ModelSelection | null;
  readonly modelRouteFallback: boolean;
  readonly modelRouteError: string | null;
  readonly holdReason?: ScheduledTaskModelRouteHoldReason;
}

export const NO_MODEL_ROUTE_RESOLUTION: ScheduledTaskModelRouteResolution = {
  modelRoute: null,
  resolvedModelSelection: null,
  modelRouteFallback: false,
  modelRouteError: null,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseModelRouteResolverOutput(
  stdout: string,
  input: {
    readonly taskId: ScheduledTaskId;
    readonly fireKey: string;
    readonly projectId: ProjectId;
    readonly modelRoute: ScheduledTaskModelRoute;
  },
):
  | { readonly ok: true; readonly modelSelection: ModelSelection }
  | { readonly ok: false; readonly error: string; readonly targetUnverifiable?: true } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "resolver produced empty output" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "resolver returned invalid JSON" };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "resolver output must be a JSON object" };
  }
  const target = parsed.target;
  if (!isPlainObject(target)) {
    return { ok: false, error: "resolver output missing target" };
  }
  const strict = input.modelRoute.strict === true;
  if (
    strict &&
    (parsed.scheduled_task !== input.taskId ||
      parsed.run !== input.fireKey ||
      parsed.role !== input.modelRoute.role ||
      (input.modelRoute.class !== undefined && parsed.class !== input.modelRoute.class) ||
      (target.projectId !== undefined && target.projectId !== input.projectId))
  ) {
    return {
      ok: false,
      error: "resolver target does not match this occurrence",
      targetUnverifiable: true,
    };
  }
  const instanceId = decodeProviderInstanceId(target.providerInstanceId);
  if (Option.isNone(instanceId)) {
    return { ok: false, error: "resolver target missing providerInstanceId" };
  }
  const model = decodeModel(target.model);
  if (Option.isNone(model)) {
    return { ok: false, error: "resolver target missing model" };
  }
  if (strict && (target.providerInstanceId !== instanceId.value || target.model !== model.value)) {
    return { ok: false, error: "resolver target is not canonical", targetUnverifiable: true };
  }
  const rawOptions = target.options;
  let options: ReadonlyArray<ProviderOptionSelection> | undefined;
  if (rawOptions === undefined || rawOptions === null) {
    options = undefined;
  } else if (Array.isArray(rawOptions)) {
    const decoded = decodeOptionSelectionArray(rawOptions);
    if (Option.isNone(decoded)) {
      return { ok: false, error: "resolver target has invalid options" };
    }
    options = decoded.value;
  } else if (isPlainObject(rawOptions)) {
    const decoded = decodeOptionSelectionRecord(rawOptions);
    if (Option.isNone(decoded)) {
      return { ok: false, error: "resolver target has invalid options" };
    }
    options = decoded.value;
  } else {
    return { ok: false, error: "resolver target has invalid options" };
  }
  if (strict && options !== undefined) {
    const exactOptions = Array.isArray(rawOptions)
      ? rawOptions.every((option, index) => {
          const decoded = options?.[index];
          return (
            decoded !== undefined &&
            isPlainObject(option) &&
            option.id === decoded.id &&
            option.value === decoded.value
          );
        })
      : isPlainObject(rawOptions) &&
        Object.keys(rawOptions).length === options.length &&
        options.every(({ id, value }) => Object.hasOwn(rawOptions, id) && rawOptions[id] === value);
    if (!exactOptions || new Set(options.map(({ id }) => id)).size !== options.length) {
      return { ok: false, error: "resolver target has invalid options" };
    }
  }
  return {
    ok: true,
    modelSelection: createModelSelection(instanceId.value, model.value, options),
  };
}

export function modelRouteHold(
  modelRoute: ScheduledTaskModelRoute,
  holdReason: ScheduledTaskModelRouteHoldReason,
): ScheduledTaskModelRouteResolution {
  return {
    modelRoute,
    resolvedModelSelection: null,
    modelRouteFallback: false,
    modelRouteError: holdReason,
    holdReason,
  };
}

function unresolvedRoute(
  modelRoute: ScheduledTaskModelRoute,
  reason: ScheduledTaskModelRouteHoldReason,
  error: string,
): ScheduledTaskModelRouteResolution {
  if (modelRoute.strict === true) return modelRouteHold(modelRoute, reason);
  return {
    modelRoute,
    resolvedModelSelection: null,
    modelRouteFallback: true,
    modelRouteError: error,
  };
}

function advertisesExactSelection(provider: ServerProvider, selection: ModelSelection): boolean {
  if (
    selection.model === "default" ||
    selection.model === ANTIGRAVITY_DEFAULT_MODEL ||
    !provider.installed ||
    provider.status !== "ready" ||
    !isProviderAvailable(provider) ||
    provider.auth.status === "unauthenticated" ||
    provider.modelsRetained === true ||
    provider.modelsIncomplete === true
  )
    return false;
  const model = provider.models.find(({ slug }) => slug === selection.model);
  if (
    model === undefined ||
    provider.updateRequiredModels?.some(({ slug }) => slug === model.slug)
  ) {
    return false;
  }
  return (selection.options ?? []).every(({ id, value }) => {
    const descriptor = model.capabilities?.optionDescriptors?.find((option) => option.id === id);
    return descriptor?.type === "boolean"
      ? typeof value === "boolean"
      : descriptor?.options.some((option) => option.id === value) === true;
  });
}

export const resolveScheduledTaskModelRoute = Effect.fn("ScheduledTaskService.resolveModelRoute")(
  function* (input: {
    readonly taskId: ScheduledTaskId;
    readonly fireKey: string;
    readonly projectId: ProjectId;
    readonly modelRoute: ScheduledTaskModelRoute;
    readonly timeoutMs?: number | undefined;
  }): Effect.fn.Return<
    ScheduledTaskModelRouteResolution,
    never,
    | ServerSettings.ServerSettingsService
    | ProviderRegistry.ProviderRegistry
    | ChildProcessSpawner.ChildProcessSpawner
  > {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const settingsResult = yield* serverSettings.getSettings.pipe(Effect.result);
    if (settingsResult._tag === "Failure") {
      return unresolvedRoute(input.modelRoute, "resolver_failed", "failed to read server settings");
    }
    const settings = settingsResult.success;
    const command = settings.scheduledTaskModelRouteCommand;
    const executable = command?.[0];
    if (command === undefined || command.length === 0 || executable === undefined) {
      return unresolvedRoute(input.modelRoute, "resolver_unconfigured", "resolver not configured");
    }

    const args = [
      ...command.slice(1),
      "--scheduled-task",
      input.taskId,
      "--run",
      input.fireKey,
      "--role",
      input.modelRoute.role,
      ...(input.modelRoute.class === undefined ? [] : ["--class", input.modelRoute.class]),
      "--json",
    ];
    const timeoutMs = input.timeoutMs ?? MODEL_ROUTE_RESOLVER_TIMEOUT_MS;

    const execution = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner
          .spawn(
            ChildProcess.make(executable, args, {
              shell: false,
              stdin: "ignore",
              stdout: "pipe",
              stderr: "ignore",
              forceKillAfter: FORCE_KILL_AFTER,
            }),
          )
          .pipe(
            Effect.catchDefect((cause) => Effect.fail(new ModelRouteResolverRunError({ cause }))),
          );

        const stdout = yield* collectUint8StreamText({
          stream: child.stdout,
          maxBytes: MODEL_ROUTE_MAX_OUTPUT_BYTES,
          truncatedMarker: "",
        });
        const exitCode = yield* child.exitCode;
        return { stdout, exitCode };
      }),
    ).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.result);

    if (execution._tag === "Failure") {
      return unresolvedRoute(input.modelRoute, "resolver_failed", "resolver failed to run");
    }
    if (Option.isNone(execution.success)) {
      return unresolvedRoute(
        input.modelRoute,
        "resolver_timeout",
        `resolver timed out after ${Math.round(timeoutMs / 1000)}s`,
      );
    }

    const { stdout, exitCode } = execution.success.value;
    if (exitCode !== 0) {
      return unresolvedRoute(
        input.modelRoute,
        "resolver_failed",
        `resolver exited with code ${exitCode}`,
      );
    }
    if (stdout.truncated) {
      return unresolvedRoute(
        input.modelRoute,
        "resolver_invalid_output",
        `resolver output exceeded ${MODEL_ROUTE_MAX_OUTPUT_BYTES} byte limit`,
      );
    }

    const parsed = parseModelRouteResolverOutput(stdout.text, input);
    if (!parsed.ok) {
      return unresolvedRoute(
        input.modelRoute,
        parsed.targetUnverifiable ? "target_unverifiable" : "resolver_invalid_output",
        parsed.error,
      );
    }

    const currentSettings =
      input.modelRoute.strict === true
        ? yield* serverSettings.getSettings.pipe(Effect.option)
        : Option.some(settings);
    if (Option.isNone(currentSettings)) {
      return modelRouteHold(input.modelRoute, "target_unverifiable");
    }
    const providers = yield* providerRegistry.getProviders;
    const provider = providers.find(
      (candidate) => candidate.instanceId === parsed.modelSelection.instanceId,
    );
    if (provider === undefined) {
      return unresolvedRoute(
        input.modelRoute,
        "target_unverifiable",
        "provider instance is unknown",
      );
    }
    if (
      !provider.enabled ||
      !resolveProjectProviderInstanceEnabled(
        currentSettings.value,
        input.projectId,
        provider.instanceId,
      )
    ) {
      return unresolvedRoute(
        input.modelRoute,
        "target_unverifiable",
        "provider instance is disabled",
      );
    }
    if (
      input.modelRoute.strict === true &&
      !advertisesExactSelection(provider, parsed.modelSelection)
    ) {
      return modelRouteHold(input.modelRoute, "target_unverifiable");
    }

    return {
      modelRoute: input.modelRoute,
      resolvedModelSelection: parsed.modelSelection,
      modelRouteFallback: false,
      modelRouteError: null,
    };
  },
);
