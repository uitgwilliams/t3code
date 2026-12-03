import {
  type ModelSelection,
  type ProjectId,
  ProviderInstanceId,
  ProviderOptionSelection,
  ProviderOptionSelections,
  type ScheduledTaskId,
  type ScheduledTaskModelRoute,
  TrimmedNonEmptyString,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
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
const MODEL_ROUTE_ERROR_MAX_CHARS = 500;
const MODEL_ROUTE_MAX_OUTPUT_BYTES = 256 * 1024;
const FORCE_KILL_AFTER = "1 second";

class ModelRouteResolverRunError extends Schema.TaggedError<ModelRouteResolverRunError>()(
  "ModelRouteResolverRunError",
  { cause: Schema.Defect() },
) {}
const isModelRouteResolverRunError = Schema.is(ModelRouteResolverRunError);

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
}

export const NO_MODEL_ROUTE_RESOLUTION: ScheduledTaskModelRouteResolution = {
  modelRoute: null,
  resolvedModelSelection: null,
  modelRouteFallback: false,
  modelRouteError: null,
};

function truncateModelRouteError(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length <= MODEL_ROUTE_ERROR_MAX_CHARS) return trimmed;
  const end = splitsSurrogatePair(trimmed, MODEL_ROUTE_ERROR_MAX_CHARS - 1)
    ? MODEL_ROUTE_ERROR_MAX_CHARS - 2
    : MODEL_ROUTE_ERROR_MAX_CHARS - 1;
  return `${trimmed.slice(0, end)}…`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseModelRouteResolverOutput(
  stdout: string,
):
  | { readonly ok: true; readonly modelSelection: ModelSelection }
  | { readonly ok: false; readonly error: string } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "resolver produced empty output" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (cause) {
    return {
      ok: false,
      error: `resolver returned invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "resolver output must be a JSON object" };
  }
  const target = parsed.target;
  if (!isPlainObject(target)) {
    return { ok: false, error: "resolver output missing target" };
  }
  const instanceId = decodeProviderInstanceId(target.providerInstanceId);
  if (Option.isNone(instanceId)) {
    return { ok: false, error: "resolver target missing providerInstanceId" };
  }
  const model = decodeModel(target.model);
  if (Option.isNone(model)) {
    return { ok: false, error: "resolver target missing model" };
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
  return {
    ok: true,
    modelSelection: createModelSelection(instanceId.value, model.value, options),
  };
}

function fallbackResolution(
  modelRoute: ScheduledTaskModelRoute,
  error: string,
): ScheduledTaskModelRouteResolution {
  return {
    modelRoute,
    resolvedModelSelection: null,
    modelRouteFallback: true,
    modelRouteError: truncateModelRouteError(error),
  };
}

function formatError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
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
      return fallbackResolution(
        input.modelRoute,
        `failed to read server settings: ${formatError(settingsResult.failure)}`,
      );
    }
    const settings = settingsResult.success;
    const command = settings.scheduledTaskModelRouteCommand;
    const executable = command?.[0];
    if (command === undefined || command.length === 0 || executable === undefined) {
      return fallbackResolution(input.modelRoute, "resolver not configured");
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
              stderr: "pipe",
              forceKillAfter: FORCE_KILL_AFTER,
            }),
          )
          .pipe(
            Effect.catchDefect((cause) => Effect.fail(new ModelRouteResolverRunError({ cause }))),
          );

        const [stdout, stderr] = yield* Effect.all(
          [
            collectUint8StreamText({
              stream: child.stdout,
              maxBytes: MODEL_ROUTE_MAX_OUTPUT_BYTES,
              truncatedMarker: "",
            }),
            collectUint8StreamText({
              stream: child.stderr,
              maxBytes: MODEL_ROUTE_MAX_OUTPUT_BYTES,
              truncatedMarker: "",
            }),
          ],
          { concurrency: "unbounded" },
        );
        const exitCode = yield* child.exitCode;
        return { stdout, stderr, exitCode };
      }),
    ).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.result);

    if (execution._tag === "Failure") {
      const cause = isModelRouteResolverRunError(execution.failure)
        ? execution.failure.cause
        : execution.failure;
      return fallbackResolution(input.modelRoute, `resolver failed to run: ${formatError(cause)}`);
    }
    if (Option.isNone(execution.success)) {
      return fallbackResolution(
        input.modelRoute,
        `resolver timed out after ${Math.round(timeoutMs / 1000)}s`,
      );
    }

    const { stdout, stderr, exitCode } = execution.success.value;
    if (exitCode !== 0) {
      const detail = stderr.text.trim();
      return fallbackResolution(
        input.modelRoute,
        detail.length > 0
          ? `resolver exited with code ${exitCode}: ${detail}`
          : `resolver exited with code ${exitCode}`,
      );
    }
    if (stdout.truncated) {
      return fallbackResolution(
        input.modelRoute,
        `resolver output exceeded ${MODEL_ROUTE_MAX_OUTPUT_BYTES} byte limit`,
      );
    }

    const parsed = parseModelRouteResolverOutput(stdout.text);
    if (!parsed.ok) {
      return fallbackResolution(input.modelRoute, parsed.error);
    }

    const providers = yield* providerRegistry.getProviders;
    const provider = providers.find(
      (candidate) => candidate.instanceId === parsed.modelSelection.instanceId,
    );
    if (provider === undefined) {
      return fallbackResolution(
        input.modelRoute,
        `provider instance '${parsed.modelSelection.instanceId}' is unknown`,
      );
    }
    if (
      !provider.enabled ||
      !resolveProjectProviderInstanceEnabled(settings, input.projectId, provider.instanceId)
    ) {
      return fallbackResolution(
        input.modelRoute,
        `provider instance '${parsed.modelSelection.instanceId}' is disabled`,
      );
    }

    return {
      modelRoute: input.modelRoute,
      resolvedModelSelection: parsed.modelSelection,
      modelRouteFallback: false,
      modelRouteError: null,
    };
  },
);
