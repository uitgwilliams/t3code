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
  type ThreadId,
  TrimmedNonEmptyString,
  isProviderAvailable,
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
const MODEL_ROUTE_MAX_OUTPUT_BYTES = 256 * 1024;
const MODEL_ROUTE_MAX_STDERR_BYTES = 2048;
const MODEL_ROUTE_RAW_STDERR_BYTES = 4096;
const MODEL_ROUTE_HOLD_DETAIL_MAX_CHARS = 500;
const MODEL_ROUTE_STDERR_TRUNCATED_MARKER = "... [truncated]";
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
  readonly holdCode?: string | null;
  readonly holdDetail?: string | null;
  readonly stderr?: string | null;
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

const SENSITIVE_KEY_WORD =
  "(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|session[_-]?token|client[_-]?secret|webhook[_-]?secret|signing[_-]?secret|private[_-]?key|secret|password|passwd|passphrase|token|credential|authorization|cookie|jwt)";
const SENSITIVE_KEY_PREFIX = `(?:["'][^"'\\r\\n]{0,40}${SENSITIVE_KEY_WORD}[^"'\\r\\n]{0,20}["']|\\b[A-Za-z0-9_.-]{0,30}${SENSITIVE_KEY_WORD}[A-Za-z0-9_.-]{0,20})\\s*[:=]\\s*`;
const SENSITIVE_QUOTED_START = new RegExp(`(${SENSITIVE_KEY_PREFIX})(["'\`])`, "gi");

const REDACTION_PATTERNS_BEFORE_QUOTED: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 -]+-----[\s\S]*?-----END [A-Z0-9 -]+-----/g, "[REDACTED]"],
  [/-----BEGIN\b[\s\S]*/g, "[REDACTED]"],
  [/(\b(?:proxy-)?authorization\s*:\s*|\b(?:set-)?cookie\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]"],
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g, "[REDACTED]"],
  [/\bsk-(?:ant-|proj-|svcacct-|live-|test-|or-v1-)?[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{12,}\b/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [
    /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,})\b/g,
    "[REDACTED]",
  ],
  [/(https?:\/\/[^:\s/@]+:)[^@\s/]+(@)/gi, "$1[REDACTED]$2"],
];

const REDACTION_PATTERNS_AFTER_QUOTED: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(`(${SENSITIVE_KEY_PREFIX})[^\\s"',;}{]+`, "gi"), "$1[REDACTED]"],
  [
    /\b(?=[A-Za-z0-9_+/-]{32,}\b)(?=[A-Za-z0-9_+/-]*[A-Za-z])(?=[A-Za-z0-9_+/-]*\d)[A-Za-z0-9_+/-]{32,}\b/g,
    "[REDACTED]",
  ],
];

/**
 * Redact quoted sensitive values across single and multiple lines. Fails closed:
 * an unterminated quote or dangling escape at capture end redacts through EOF.
 */
function redactQuotedSensitiveValues(input: string): string {
  SENSITIVE_QUOTED_START.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = SENSITIVE_QUOTED_START.exec(input)) !== null) {
    const matchStart = match.index;
    const prefix = match[1]!;
    const quote = match[2]!;
    const quoteStart = matchStart + prefix.length;
    const isTriple =
      (quote === '"' || quote === "'") &&
      input[quoteStart + 1] === quote &&
      input[quoteStart + 2] === quote;
    const delim = isTriple ? `${quote}${quote}${quote}` : quote;
    let i = quoteStart + delim.length;
    let closed = false;
    while (i < input.length) {
      const ch = input[i];
      if (ch === "\\") {
        if (i + 1 >= input.length) {
          break;
        }
        i += 2;
        continue;
      }
      if (isTriple) {
        if (input.startsWith(delim, i)) {
          i += delim.length;
          closed = true;
          break;
        }
      } else if (ch === quote) {
        i += 1;
        closed = true;
        break;
      }
      i += 1;
    }
    out += input.slice(cursor, matchStart);
    out += `${prefix}${delim}[REDACTED]${delim}`;
    if (!closed) {
      return out;
    }
    cursor = i;
    SENSITIVE_QUOTED_START.lastIndex = i;
  }
  return cursor === 0 ? input : out + input.slice(cursor);
}

function redactResolverText(input: string): string {
  let text = input;
  for (const [pattern, replacement] of REDACTION_PATTERNS_BEFORE_QUOTED) {
    text = text.replace(pattern, replacement);
  }
  text = redactQuotedSensitiveValues(text);
  for (const [pattern, replacement] of REDACTION_PATTERNS_AFTER_QUOTED) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

function stripControlChars(text: string, keepNewlines: boolean): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x7f || (code < 0x20 && !(keepNewlines && (code === 0x09 || code === 0x0a)))) {
      out += " ";
    } else {
      out += text[i];
    }
  }
  return out;
}

function sanitizeResolverStderr(raw: string, streamTruncated: boolean): string | null {
  const cleaned = stripControlChars(redactResolverText(raw), true).trim();
  if (cleaned.length === 0) return null;
  const encoded = new TextEncoder().encode(cleaned);
  if (!streamTruncated && encoded.byteLength <= MODEL_ROUTE_MAX_STDERR_BYTES) {
    return cleaned;
  }
  const markerBytes = Buffer.byteLength(MODEL_ROUTE_STDERR_TRUNCATED_MARKER, "utf8");
  const budget = Math.max(0, MODEL_ROUTE_MAX_STDERR_BYTES - markerBytes);
  const prefix = new TextDecoder().decode(encoded.subarray(0, budget), { stream: true }).trimEnd();
  return `${prefix}${MODEL_ROUTE_STDERR_TRUNCATED_MARKER}`;
}

function sanitizeHoldCode(raw: unknown, unknownAction: boolean): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (
      trimmed.length > 0 &&
      redactResolverText(trimmed) === trimmed &&
      /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(trimmed)
    ) {
      const normalized = trimmed
        .toLowerCase()
        .replace(/-/g, "_")
        .replace(/_+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 64);
      if (normalized.length > 0) return normalized;
    }
  }
  return unknownAction ? "unknown_action" : null;
}

function sanitizeHoldDetail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = stripControlChars(redactResolverText(raw), false).replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return null;
  if (normalized.length <= MODEL_ROUTE_HOLD_DETAIL_MAX_CHARS) return normalized;
  const limit = splitsSurrogatePair(normalized, MODEL_ROUTE_HOLD_DETAIL_MAX_CHARS)
    ? MODEL_ROUTE_HOLD_DETAIL_MAX_CHARS - 1
    : MODEL_ROUTE_HOLD_DETAIL_MAX_CHARS;
  return normalized.slice(0, limit).trimEnd();
}

function formatCoordinatorHoldError(holdCode: string | null, holdDetail: string | null): string {
  const base = holdCode === null ? "coordinator_hold" : `coordinator_hold: ${holdCode}`;
  return holdDetail === null ? base : `${base} - ${holdDetail}`;
}

function echoFieldsMatch(
  parsed: Record<string, unknown>,
  input: {
    readonly taskId: ScheduledTaskId;
    readonly fireKey: string;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId | null;
    readonly modelRoute: ScheduledTaskModelRoute;
  },
): boolean {
  return (
    parsed.scheduled_task === input.taskId &&
    parsed.run === input.fireKey &&
    parsed.role === input.modelRoute.role &&
    (input.modelRoute.class === undefined || parsed.class === input.modelRoute.class) &&
    (parsed.project === undefined || parsed.project === input.projectId) &&
    (parsed.thread === undefined || parsed.thread === input.threadId)
  );
}

type ParsedResolverOutput =
  | { readonly kind: "run"; readonly modelSelection: ModelSelection }
  | {
      readonly kind: "hold";
      readonly holdCode: string | null;
      readonly holdDetail: string | null;
    }
  | { readonly kind: "hold_mismatch" }
  | { readonly kind: "error"; readonly error: string; readonly targetUnverifiable?: true };

function parseModelRouteResolverOutput(
  stdout: string,
  input: {
    readonly taskId: ScheduledTaskId;
    readonly fireKey: string;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId | null;
    readonly modelRoute: ScheduledTaskModelRoute;
  },
): ParsedResolverOutput {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { kind: "error", error: "resolver produced empty output" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: "error", error: "resolver returned invalid JSON" };
  }
  if (!isPlainObject(parsed)) {
    return { kind: "error", error: "resolver output must be a JSON object" };
  }

  const strict = input.modelRoute.strict === true;
  if (strict) {
    const action = parsed.action;
    const isUnknownAction = action !== undefined && action !== "run" && action !== "hold";
    const isHold =
      (action !== undefined && action !== "run") || parsed.allow === false || parsed.ok === false;
    if (isHold) {
      if (!echoFieldsMatch(parsed, input)) {
        return { kind: "hold_mismatch" };
      }
      return {
        kind: "hold",
        holdCode: sanitizeHoldCode(parsed.reason, isUnknownAction),
        holdDetail: sanitizeHoldDetail(parsed.detail),
      };
    }
  }

  const target = parsed.target;
  if (!isPlainObject(target)) {
    return { kind: "error", error: "resolver output missing target" };
  }
  if (
    strict &&
    (!echoFieldsMatch(parsed, input) ||
      (target.projectId !== undefined && target.projectId !== input.projectId))
  ) {
    return {
      kind: "error",
      error: "resolver target does not match this occurrence",
      targetUnverifiable: true,
    };
  }
  const instanceId = decodeProviderInstanceId(target.providerInstanceId);
  if (Option.isNone(instanceId)) {
    return { kind: "error", error: "resolver target missing providerInstanceId" };
  }
  const model = decodeModel(target.model);
  if (Option.isNone(model)) {
    return { kind: "error", error: "resolver target missing model" };
  }
  if (strict && (target.providerInstanceId !== instanceId.value || target.model !== model.value)) {
    return {
      kind: "error",
      error: "resolver target is not canonical",
      targetUnverifiable: true,
    };
  }
  const rawOptions = target.options;
  let options: ReadonlyArray<ProviderOptionSelection> | undefined;
  if (rawOptions === undefined || rawOptions === null) {
    options = undefined;
  } else if (Array.isArray(rawOptions)) {
    const decoded = decodeOptionSelectionArray(rawOptions);
    if (Option.isNone(decoded)) {
      return { kind: "error", error: "resolver target has invalid options" };
    }
    options = decoded.value;
  } else if (isPlainObject(rawOptions)) {
    const decoded = decodeOptionSelectionRecord(rawOptions);
    if (Option.isNone(decoded)) {
      return { kind: "error", error: "resolver target has invalid options" };
    }
    options = decoded.value;
  } else {
    return { kind: "error", error: "resolver target has invalid options" };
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
      return { kind: "error", error: "resolver target has invalid options" };
    }
  }
  return {
    kind: "run",
    modelSelection: createModelSelection(instanceId.value, model.value, options),
  };
}

export function modelRouteHold(
  modelRoute: ScheduledTaskModelRoute,
  holdReason: ScheduledTaskModelRouteHoldReason,
  options?: { readonly stderr?: string | null },
): ScheduledTaskModelRouteResolution {
  return {
    modelRoute,
    resolvedModelSelection: null,
    modelRouteFallback: false,
    modelRouteError: holdReason,
    holdReason,
    ...(options?.stderr === undefined ? {} : { stderr: options.stderr }),
  };
}

function modelRouteCoordinatorHold(
  modelRoute: ScheduledTaskModelRoute,
  details: {
    readonly holdCode: string | null;
    readonly holdDetail: string | null;
    readonly stderr: string | null;
  },
): ScheduledTaskModelRouteResolution {
  return {
    modelRoute,
    resolvedModelSelection: null,
    modelRouteFallback: false,
    modelRouteError: formatCoordinatorHoldError(details.holdCode, details.holdDetail),
    holdReason: "coordinator_hold",
    holdCode: details.holdCode,
    holdDetail: details.holdDetail,
    stderr: details.stderr,
  };
}

function unresolvedRoute(
  modelRoute: ScheduledTaskModelRoute,
  reason: ScheduledTaskModelRouteHoldReason,
  error: string,
  stderr?: string | null,
): ScheduledTaskModelRouteResolution {
  if (modelRoute.strict === true) {
    return modelRouteHold(modelRoute, reason, stderr === undefined ? undefined : { stderr });
  }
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
    readonly threadId?: ThreadId | null | undefined;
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

    const strict = input.modelRoute.strict === true;
    const threadId = input.threadId ?? null;
    const args = [
      ...command.slice(1),
      "--scheduled-task",
      input.taskId,
      "--run",
      input.fireKey,
      "--role",
      input.modelRoute.role,
      ...(input.modelRoute.class === undefined ? [] : ["--class", input.modelRoute.class]),
      ...(strict
        ? ["--project", input.projectId, ...(threadId === null ? [] : ["--thread", threadId])]
        : []),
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
              stderr: strict ? "pipe" : "ignore",
              forceKillAfter: FORCE_KILL_AFTER,
            }),
          )
          .pipe(
            Effect.catchDefect((cause) => Effect.fail(new ModelRouteResolverRunError({ cause }))),
          );

        const [stdout, stderrRaw] = strict
          ? yield* Effect.all(
              [
                collectUint8StreamText({
                  stream: child.stdout,
                  maxBytes: MODEL_ROUTE_MAX_OUTPUT_BYTES,
                  truncatedMarker: "",
                }),
                collectUint8StreamText({
                  stream: child.stderr,
                  maxBytes: MODEL_ROUTE_RAW_STDERR_BYTES,
                  truncatedMarker: "",
                }),
              ],
              { concurrency: "unbounded" },
            )
          : ([
              yield* collectUint8StreamText({
                stream: child.stdout,
                maxBytes: MODEL_ROUTE_MAX_OUTPUT_BYTES,
                truncatedMarker: "",
              }),
              null,
            ] as const);
        const exitCode = yield* child.exitCode;
        return { stdout, stderrRaw, exitCode };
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

    const { stdout, stderrRaw, exitCode } = execution.success.value;
    const stderr =
      stderrRaw === null ? undefined : sanitizeResolverStderr(stderrRaw.text, stderrRaw.truncated);
    if (exitCode !== 0) {
      return unresolvedRoute(
        input.modelRoute,
        "resolver_failed",
        `resolver exited with code ${exitCode}`,
        stderr,
      );
    }
    if (stdout.truncated) {
      return unresolvedRoute(
        input.modelRoute,
        "resolver_invalid_output",
        `resolver output exceeded ${MODEL_ROUTE_MAX_OUTPUT_BYTES} byte limit`,
        stderr,
      );
    }

    const parsed = parseModelRouteResolverOutput(stdout.text, {
      taskId: input.taskId,
      fireKey: input.fireKey,
      projectId: input.projectId,
      threadId,
      modelRoute: input.modelRoute,
    });
    if (parsed.kind === "hold_mismatch") {
      return modelRouteHold(
        input.modelRoute,
        "target_unverifiable",
        stderr === undefined ? undefined : { stderr },
      );
    }
    if (parsed.kind === "hold") {
      return modelRouteCoordinatorHold(input.modelRoute, {
        holdCode: parsed.holdCode,
        holdDetail: parsed.holdDetail,
        stderr: stderr ?? null,
      });
    }
    if (parsed.kind === "error") {
      return unresolvedRoute(
        input.modelRoute,
        parsed.targetUnverifiable ? "target_unverifiable" : "resolver_invalid_output",
        parsed.error,
        stderr,
      );
    }

    const currentSettings = strict
      ? yield* serverSettings.getSettings.pipe(Effect.option)
      : Option.some(settings);
    if (Option.isNone(currentSettings)) {
      return modelRouteHold(
        input.modelRoute,
        "target_unverifiable",
        stderr === undefined ? undefined : { stderr },
      );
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
        stderr,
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
        stderr,
      );
    }
    if (strict && !advertisesExactSelection(provider, parsed.modelSelection)) {
      return modelRouteHold(
        input.modelRoute,
        "target_unverifiable",
        stderr === undefined ? undefined : { stderr },
      );
    }

    return {
      modelRoute: input.modelRoute,
      resolvedModelSelection: parsed.modelSelection,
      modelRouteFallback: false,
      modelRouteError: null,
      ...(stderr === undefined ? {} : { stderr }),
    };
  },
);
