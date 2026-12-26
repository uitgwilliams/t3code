import {
  MONITORS_CI_EXPECTED_VERSION,
  type MonitorsCiBairHost,
  type MonitorsCiSnapshot,
  type MonitorsCiSlotHolds,
  type MonitorsCiSlotHoldsCoverage,
  type MonitorsCiSourcedNumber,
} from "@t3tools/contracts/monitorsCi";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const CAP = { jobs: 200, recent: 50, history: 60, pool: 64, holds: 64, repos: 128, map: 16 };
const MAX_DURATION_SECONDS = 10 * 365 * 24 * 60 * 60;
const MAX_DURATION_MINUTES = 10 * 365 * 24 * 60;
const FREE_TEXT_INPUT_MULT = 4;
const IDENT_RAW_PAD = 32;
const HEX_RUN_MIN = 32;
const REDACTED = "[removed]";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SAFE_FREE_CHARS_RE = /^[\p{L}\p{M}\p{Nd} .,_\-+#()[\]&'"!?%=*:;@<>|/\u00B7\u2010-\u2015]+$/u;
const LOOKALIKE_RE = /[\u02CB\u02CE-\u02D1\u0337\u0338\u20E5]/;
const ASCII_KEY_RUN_RE = /[A-Za-z0-9]{32}/;
const SLASH_PART_RE = /^[\p{L}\p{Nd}][\p{L}\p{M}\p{Nd}._-]*$/u;
const OPEN_WRAP = "([<'\"";
const CLOSE_WRAP = ")]>'\",;:!?";

const isAsciiLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isHexCode = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isIdentChar = (c: number) =>
  (c >= 48 && c <= 57) ||
  isAsciiLetter(c) ||
  c === 46 ||
  c === 95 ||
  c === 58 ||
  c === 64 ||
  c === 45;

const isValidIdent = (s: string, allowSystemdEscape: boolean): boolean => {
  let hexRun = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (
      allowSystemdEscape &&
      c === 92 &&
      i + 3 < s.length &&
      s.charCodeAt(i + 1) === 120 &&
      isHexCode(s.charCodeAt(i + 2)) &&
      isHexCode(s.charCodeAt(i + 3))
    ) {
      hexRun = 0;
      i += 3;
      continue;
    }
    if (!isIdentChar(c)) return false;
    if (isHexCode(c)) {
      if (++hexRun >= HEX_RUN_MIN) return false;
    } else {
      hexRun = 0;
    }
  }
  return true;
};

const isSafeSlashPart = (part: string): boolean => SLASH_PART_RE.test(part) && !part.includes("..");

const isSafeSlashWord = (word: string, isBranch: boolean): boolean => {
  if (!isBranch && word === "/") return true;
  let start = 0;
  let end = word.length;
  if (!isBranch) {
    while (start < end && OPEN_WRAP.includes(word[start]!)) start += 1;
    let strippedDot = false;
    while (end > start) {
      const ch = word[end - 1]!;
      if (CLOSE_WRAP.includes(ch)) {
        end -= 1;
      } else if (
        !strippedDot &&
        ch === "." &&
        end - 1 > start &&
        word[end - 2] !== "." &&
        word[end - 2] !== "/"
      ) {
        strippedDot = true;
        end -= 1;
      } else {
        break;
      }
    }
  }
  const core = word.slice(start, end);
  const body = core.startsWith("@") ? core.slice(1) : core;
  const parts = body.split("/");
  return (isBranch ? parts.length >= 2 : parts.length === 2) && parts.every(isSafeSlashPart);
};

const isSafeFreeForm = (s: string, isBranch: boolean): boolean => {
  if (isBranch && (s.includes(" ") || s === "." || s === "..")) return false;
  if (!SAFE_FREE_CHARS_RE.test(s) || LOOKALIKE_RE.test(s)) return false;
  if (ASCII_KEY_RUN_RE.test(s.replace(/\p{M}/gu, ""))) return false;
  if (!s.includes("/")) return true;
  if (isBranch) return isSafeSlashWord(s, true);
  return s.split(" ").every((w) => !w.includes("/") || isSafeSlashWord(w, false));
};

const isSafeFreeText = (s: string, isBranch: boolean): boolean => {
  if (!isSafeFreeForm(s, isBranch)) return false;
  const nfkc = s.normalize("NFKC");
  return nfkc === s || isSafeFreeForm(nfkc, isBranch);
};

const collapseSpaces = (s: string) => s.replace(/ {2,}/g, " ").replace(/^ +| +$/g, "");

const truncateSafe = (s: string, max: number, isBranch: boolean): string => {
  if (s.length <= max) return s;
  let cut = max;
  const prev = s.charCodeAt(cut - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
  let out = s.slice(0, cut).replace(/ +$/g, "");
  if (out.length > 0 && isSafeFreeText(out, isBranch)) return out;
  const lastSlash = out.lastIndexOf("/");
  if (lastSlash > 0) {
    out = out.slice(0, lastSlash).replace(/ +$/g, "");
    if (out.length > 0 && isSafeFreeText(out, isBranch)) return out;
  }
  return REDACTED;
};

const parseText = (
  v: unknown,
  max: number,
  kind: "ident" | "unit" | "free" | "branch",
): string | null => {
  if (typeof v !== "string" || v.length === 0) return null;
  if (kind === "ident" || kind === "unit") {
    if (v.length > max + IDENT_RAW_PAD) return null;
    const clean = v.replace(/\p{Cc}/gu, "").trim();
    return clean.length === 0 || clean.length > max || !isValidIdent(clean, kind === "unit")
      ? null
      : clean;
  }
  if (v.length > max * FREE_TEXT_INPUT_MULT) return REDACTED;
  const isBranch = kind === "branch";
  const wsNorm = v.replace(/[\t\n\r\v\f]/g, " ");
  const hasCtrl = /\p{Cc}/u.test(wsNorm);
  const clean = collapseSpaces(hasCtrl ? wsNorm.replace(/\p{Cc}/gu, " ") : wsNorm);
  if (clean.length === 0) return null;
  if (!isSafeFreeText(clean, isBranch)) return REDACTED;
  if (hasCtrl) {
    const joined = collapseSpaces(wsNorm.replace(/\p{Cc}/gu, ""));
    if (joined.length === 0) return null;
    if (joined !== clean && !isSafeFreeText(joined, isBranch)) return REDACTED;
  }
  return truncateSafe(clean, max, isBranch);
};

const lenient = <A>(schema: Schema.Decoder<A>) => {
  const decode = Schema.decodeUnknownOption(schema);
  return (v: unknown): A | null => Option.getOrNull(decode(v));
};
const ver = lenient(Schema.Struct({ version: Schema.Int }));
const num = lenient(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)));
const durSec = lenient(
  Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: MAX_DURATION_SECONDS })),
);
const durMin = lenient(
  Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: MAX_DURATION_MINUTES })),
);
const int = lenient(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));
const bool = lenient(Schema.Boolean);

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const epochMs = (v: unknown) => {
  const s = num(v);
  if (s === null) return null;
  const ms = Math.round(s * 1000);
  return Number.isSafeInteger(ms) ? ms : null;
};
const ident = (v: unknown, max: number) => parseText(v, max, "ident");
const unitName = (v: unknown, max: number) => parseText(v, max, "unit");
const freeText = (v: unknown, max = 120) => parseText(v, max, "free");
const branchText = (v: unknown, max = 120) => parseText(v, max, "branch");
const repo = (v: unknown): string | null => {
  if (typeof v !== "string" || v.length > 140) return null;
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/([A-Za-z0-9._-]{1,100})$/.exec(v);
  return !m || m[1]!.includes("..") || m[2] === "." || m[2] === ".." || m[2]!.includes("..")
    ? null
    : v;
};
const digits = (v: unknown): string | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0
    ? String(v)
    : typeof v === "string" && v.length <= 25 && /^[1-9]\d{0,24}$/.test(v)
      ? v
      : null;
const pr = (v: unknown): number | null => {
  const d = digits(v);
  return d !== null && d.length <= 10 && Number.isSafeInteger(Number(d)) ? Number(d) : null;
};
const repos = (v: unknown, drop: () => void): ReadonlyArray<string> | null => {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v)) {
    drop();
    return null;
  }
  const out: string[] = [];
  for (const item of v) {
    const r = repo(item);
    if (r === null || out.length >= CAP.repos) drop();
    else out.push(r);
  }
  return out;
};
const pickLimit = (a: number | null, b: number | null): MonitorsCiSourcedNumber | null =>
  a !== null
    ? { value: a, source: "limits" }
    : b !== null
      ? { value: b, source: "installed_config" }
      : null;

function keepRows<T>(
  raw: unknown,
  cap: number,
  parseRow: (item: unknown) => T | null,
  drop: () => void,
  keepTail = false,
) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    drop();
    return null;
  }
  const items: T[] = [];
  let total = 0;
  for (const entry of raw) {
    const row = parseRow(entry);
    if (row === null) {
      drop();
      continue;
    }
    total += 1;
    if (keepTail || items.length < cap) items.push(row);
    if (keepTail && items.length > cap) items.shift();
  }
  return { items, total };
}

function keepRecord<T>(
  raw: unknown,
  cap: number,
  keyMax: number,
  parseVal: (val: unknown) => T | null,
  drop: () => void,
): Record<string, T> | null {
  if (raw === undefined || raw === null) return null;
  if (!isRec(raw)) {
    drop();
    return null;
  }
  const out: Record<string, T> = {};
  let kept = 0;
  for (const [rawKey, val] of Object.entries(raw)) {
    const key = ident(rawKey, keyMax);
    if (key === null || FORBIDDEN_KEYS.has(key) || Object.hasOwn(out, key)) {
      drop();
      continue;
    }
    const parsed = parseVal(val);
    if (parsed === null) {
      drop();
      continue;
    }
    if (kept < cap) {
      out[key] = parsed;
      kept += 1;
    }
  }
  return out;
}

const slotHoldsOf = (
  status: MonitorsCiSlotHolds["status"],
  extra?: Partial<MonitorsCiSlotHolds>,
): MonitorsCiSlotHolds => ({
  status,
  coverage: null,
  scope: null,
  repo: null,
  updatedAtMs: null,
  activeSlots: null,
  maxSlots: null,
  receivedVersion: null,
  expectedVersion: null,
  holds: { items: [], total: 0 },
  ...extra,
});

function parseSlotHolds(
  raw: unknown,
  g3OverflowConfigured: boolean | null,
  drop: () => void,
): MonitorsCiSlotHolds {
  if (raw === undefined || raw === null) return slotHoldsOf("not_reported");
  if (!isRec(raw)) return slotHoldsOf("malformed");
  const v = ver(raw);
  if (v === null) return slotHoldsOf("malformed");
  if (v.version !== 1) {
    return slotHoldsOf("unsupported_version", { receivedVersion: v.version, expectedVersion: 1 });
  }
  const updatedAtMs = epochMs(raw.updated_at);
  if (updatedAtMs === null || !Array.isArray(raw.holds)) return slotHoldsOf("malformed");
  const hasRawScope = raw.scope !== undefined && raw.scope !== null;
  const hasRawRepo = raw.repo !== undefined && raw.repo !== null;
  const rawScopeClean =
    typeof raw.scope === "string" &&
    raw.scope.length <= 64 &&
    raw.scope === raw.scope.trim() &&
    !/\p{Cc}/u.test(raw.scope)
      ? ident(raw.scope, 64)
      : null;
  const [activeSlots, maxSlots, scope, reportRepo] = [
    int(raw.active_slots),
    int(raw.max_slots),
    rawScopeClean,
    repo(raw.repo),
  ];
  const coverage: MonitorsCiSlotHoldsCoverage =
    raw.scope === "host"
      ? "host"
      : hasRawRepo || scope !== null
        ? "partial"
        : hasRawScope
          ? "unknown"
          : activeSlots !== null && maxSlots !== null
            ? "host"
            : activeSlots === null && maxSlots === null && g3OverflowConfigured === true
              ? "partial"
              : "unknown";
  const holds = keepRows(
    raw.holds,
    CAP.holds,
    (e) => {
      if (!isRec(e)) return null;
      const code = ident(e.code, 80);
      return code === null
        ? null
        : {
            code,
            slots: int(e.slots),
            repo: repo(e.repo),
            jobId: digits(e.job),
            detail: freeText(e.detail, 240),
            cooldownSec: durSec(e.cooldown_s),
            retrySec: durSec(e.retry_s),
          };
    },
    drop,
  )!;
  if (raw.holds.length > 0 && holds.total === 0) return slotHoldsOf("malformed");
  return slotHoldsOf(holds.total > 0 ? "reported" : "no_reason", {
    coverage,
    scope,
    repo: reportRepo,
    updatedAtMs,
    activeSlots,
    maxSlots,
    holds,
  });
}

const commonLimits = (o: Record<string, unknown>) => ({
  maxParallel: int(o.max_parallel),
  overflowAfterSec: durSec(o.overflow_after_seconds),
  overflowMaxParallel: int(o.overflow_max_parallel),
});

/**
 * Server-only per-row validity metadata for controller rows, parallel to
 * `snapshot.pools.bair.items`. A negative value marks a present but unreadable timestamp.
 */
export interface CiControllerRowValidity {
  readonly occupancyValidUntilMs: number | null;
  readonly validUntilMs: number | null;
  readonly measuredAtMs: number | null;
}

const parseValidityMs = (raw: unknown): number | null => {
  if (raw === undefined || raw === null) return null;
  return epochMs(raw) ?? -1;
};

const parseControllerValidity = (r: unknown): CiControllerRowValidity =>
  isRec(r)
    ? {
        occupancyValidUntilMs: parseValidityMs(r.occupancy_valid_until),
        validUntilMs: parseValidityMs(r.valid_until),
        measuredAtMs: parseValidityMs(r.measured_at),
      }
    : { occupancyValidUntilMs: null, validUntilMs: null, measuredAtMs: null };

const parseBairHost = (r: unknown, drop: () => void): MonitorsCiBairHost | null => {
  if (!isRec(r)) return null;
  const host = ident(r.host, 80);
  if (host === null) return null;
  const ic = isRec(r.installed_config)
    ? {
        ...commonLimits(r.installed_config),
        repos: repos(r.installed_config.repos, drop),
        overflowRepos: repos(r.installed_config.overflow_repos, drop),
      }
    : null;
  const lm = isRec(r.limits)
    ? { ...commonLimits(r.limits), maxJobMinutes: durMin(r.limits.max_job_minutes) }
    : null;
  const g3OverflowConfigured = bool(r.g3_overflow_configured);
  return {
    unit: unitName(r.unit, 120),
    host,
    state: ident(r.state, 40),
    slots: int(r.slots),
    activeJobs: int(r.active_jobs),
    vms: int(r.vms),
    queueDepth: int(r.queue_depth),
    measuredAtMs: epochMs(r.measured_at),
    lastSuccessfulPollAtMs: epochMs(r.last_successful_poll),
    holdReason: freeText(r.hold_reason, 240),
    repos: repos(r.repos, drop),
    overflowRepos: repos(r.overflow_repos, drop),
    overflowMode: ident(r.overflow_mode, 40),
    overflowActiveJobs: int(r.overflow_active_jobs),
    installedConfig: ic,
    limits: lm,
    effectiveLimits: {
      maxParallel: pickLimit(lm?.maxParallel ?? null, ic?.maxParallel ?? null),
      maxJobMinutes: pickLimit(lm?.maxJobMinutes ?? null, null),
      overflowAfterSec: pickLimit(lm?.overflowAfterSec ?? null, ic?.overflowAfterSec ?? null),
      overflowMaxParallel: pickLimit(
        lm?.overflowMaxParallel ?? null,
        ic?.overflowMaxParallel ?? null,
      ),
    },
    g3OverflowConfigured,
    g3OverflowEligible: bool(r.g3_overflow_eligible),
    g3OverflowReason: ident(r.g3_overflow_reason, 80),
    slotHolds: parseSlotHolds(r.slot_holds, g3OverflowConfigured, drop),
  };
};

const parseRunner = (r: unknown) => {
  if (!isRec(r)) return null;
  const unit = unitName(r.unit, 120);
  return unit === null ? null : { unit, state: ident(r.state, 40), vms: int(r.vms) };
};

const jobBase = (o: Record<string, unknown>) => ({
  jobId: digits(o.id),
  repo: repo(o.repo),
  workflow: freeText(o.workflow, 120),
  name: freeText(o.name, 120),
  pr: pr(o.pr),
  branch: branchText(o.branch, 120),
});

/**
 * When the publisher last checked each repository that is active or has a listed job. The file's own
 * time also moves when a repository was not checked.
 */
export interface CiRepoChecks {
  readonly atMs: ReadonlyMap<string, number>;
  /** False when one of those repositories could not be read or has no known check. */
  readonly complete: boolean;
}

function parseRepoChecks(
  { repo_checked_at: checkedAt, active_repos: active }: Record<string, unknown>,
  jobs: MonitorsCiSnapshot["jobs"],
): CiRepoChecks {
  const checks = isRec(checkedAt) ? checkedAt : {};
  const activeNames = Array.isArray(active) ? active.slice(0, CAP.repos).map(repo) : [];
  const atMs = new Map<string, number>();
  let complete = Array.isArray(active) && active.length <= CAP.repos;
  for (const name of [...activeNames, ...(jobs?.items ?? []).map((job) => job.repo)]) {
    const checkMs = name !== null && Object.hasOwn(checks, name) ? epochMs(checks[name]) : null;
    if (name !== null && checkMs) atMs.set(name, checkMs);
    else complete = false;
  }
  return { atMs, complete };
}

export function parseCiSnapshot(bytes: Uint8Array) {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { kind: "parse_error" } as const;
  }
  if (!isRec(raw)) return { kind: "parse_error" } as const;
  const v = ver(raw);
  if (v === null) return { kind: "parse_error" } as const;
  if (v.version !== MONITORS_CI_EXPECTED_VERSION) {
    return { kind: "unsupported_version", received: v.version } as const;
  }
  const updatedAtMs = epochMs(raw.updated_at);
  if (updatedAtMs === null) return { kind: "parse_error" } as const;
  let droppedRows = 0;
  let droppedJobRows = 0;
  let droppedControllerRows = 0;
  const drop = () => void (droppedRows += 1);
  const dropJob = () => {
    droppedJobRows += 1;
    drop();
  };
  const dropController = () => {
    droppedControllerRows += 1;
    drop();
  };
  let apiRequestsTotal: number | null = null;
  if (isRec(raw.api_requests)) {
    const entries = Object.values(raw.api_requests);
    if (
      entries.every((x): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0)
    ) {
      const sum = entries.reduce((a, b) => a + b, 0);
      apiRequestsTotal = Number.isSafeInteger(sum) ? sum : null;
    }
  }
  const limits = keepRecord(
    raw.limits,
    CAP.map,
    40,
    (x) => (isRec(x) ? { slots: int(x.slots), timeoutSec: durSec(x.timeout) } : null),
    drop,
  );
  const history = keepRecord(
    raw.history,
    CAP.map,
    40,
    (x) => {
      if (!Array.isArray(x)) return null;
      const s = keepRows(
        x,
        CAP.history,
        (el) => {
          if (!isRec(el)) return null;
          const [atMs, running, queued] = [epochMs(el.at), int(el.running), int(el.queued)];
          if (atMs === null || running === null || queued === null) return null;
          const hosts = keepRecord(
            el.hosts,
            CAP.pool,
            80,
            (hv) => {
              const [r, q] = isRec(hv) ? [int(hv.running), int(hv.queued)] : [null, null];
              return r === null || q === null ? null : { running: r, queued: q };
            },
            drop,
          );
          return { atMs, running, queued, hosts };
        },
        drop,
        true,
      )!;
      return { points: s.items, total: s.total };
    },
    drop,
  );
  let controllerValidity: ReadonlyArray<CiControllerRowValidity> = [];
  let pools: MonitorsCiSnapshot["pools"] = null;
  if (raw.pools !== undefined && raw.pools !== null) {
    if (isRec(raw.pools)) {
      const bair = keepRows(
        raw.pools.bair,
        CAP.pool,
        (r) => {
          const host = parseBairHost(r, drop);
          return host === null ? null : { host, validity: parseControllerValidity(r) };
        },
        dropController,
      );
      controllerValidity = bair === null ? [] : bair.items.map(({ validity }) => validity);
      pools = {
        linux: keepRows(raw.pools.linux, CAP.pool, parseRunner, drop),
        win: keepRows(raw.pools.win, CAP.pool, parseRunner, drop),
        g3: keepRows(raw.pools.g3, CAP.pool, parseRunner, drop),
        bair:
          bair === null ? null : { items: bair.items.map(({ host }) => host), total: bair.total },
      };
    } else {
      dropController();
    }
  }
  const jobs = keepRows(
    raw.jobs,
    CAP.jobs,
    (item) => {
      if (!isRec(item)) return null;
      const base = jobBase(item);
      const status = ident(item.status, 40);
      return status === null || (base.name === null && base.jobId === null)
        ? null
        : {
            ...base,
            pool: ident(item.pool, 40),
            runner: freeText(item.runner, 120),
            status,
            // The publisher writes 0 for a job without a date.
            sinceMs: epochMs(item.since) || null,
            estimateSec: durSec(item.estimate),
            bairHost: ident(item.bair_host, 80),
          };
    },
    dropJob,
  );
  const recent = keepRows(
    raw.recent,
    CAP.recent,
    (item) => {
      if (!isRec(item)) return null;
      const base = jobBase(item);
      const conclusion = ident(item.conclusion, 40);
      return conclusion === null || (base.name === null && base.jobId === null)
        ? null
        : {
            ...base,
            conclusion,
            finishedAtMs: epochMs(item.finished),
            durationSec: durSec(item.duration),
          };
    },
    drop,
  );
  return {
    kind: "ok",
    snapshot: {
      version: MONITORS_CI_EXPECTED_VERSION,
      updatedAtMs,
      pollFailed: bool(raw.poll_failed),
      errorCount: Array.isArray(raw.errors) ? raw.errors.length : null,
      apiRequestsTotal,
      limits,
      history,
      pools,
      jobs,
      recent,
      droppedRows,
    } satisfies MonitorsCiSnapshot,
    repoChecks: parseRepoChecks(raw, jobs),
    controllerValidity,
    droppedJobRows,
    droppedControllerRows,
  } as const;
}
