// oxlint-disable effecttsgo/node-builtin-import -- Node SHA-256 verifies the router payload and receipt.
import * as NodeCrypto from "node:crypto";
import type { RoleRoutingView } from "@t3tools/contracts/roleRouting";
import { formatEastern, record } from "./roleRoutingProjection.ts";

const ttlSeconds = 7 * 24 * 60 * 60;
const digest = (raw: string) => NodeCrypto.createHash("sha256").update(raw).digest("hex");
const unavailable = { status: "unavailable" } as const;

function validateKinds(value: unknown) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([kind, rows]: [string, unknown]) => {
    if (
      !/^(mechanical|routine|standard|hard|review)(:(cu|research|ui-design|ui-build))?$/.test(
        kind,
      ) ||
      !Array.isArray(rows)
    )
      return false;
    const seen = new Set<string>();
    return rows.every((value: unknown) => {
      const row = record(value);
      const { provider, model, effort, score, source } = row;
      if (
        Object.keys(row).sort().join(",") !== "effort,model,provider,score,source" ||
        typeof model !== "string"
      )
        return false;
      const parsedProvider = /^(gemini-4-neon|gemini-pro-orchestrator-neon)$/.test(model)
        ? "gemini"
        : /^claude-[a-z]+-\d{1,2}(-\d{1,2})?(-(\d{8}|\d{4}-\d{2}-\d{2}))?$/.test(model)
          ? "claude"
          : /^gpt-\d{1,2}(\.\d{1,2})?-[a-z]+(-(\d{8}|\d{4}-\d{2}-\d{2}))?$/.test(model)
            ? "codex"
            : undefined;
      if (
        !parsedProvider ||
        provider !== parsedProvider ||
        (effort !== null &&
          effort !== "low" &&
          effort !== "medium" &&
          effort !== "high" &&
          effort !== "xhigh") ||
        (source === "role-order"
          ? score !== null
          : (source !== "scorecard" && source !== "benchmark") ||
            typeof score !== "number" ||
            !Number.isFinite(score))
      )
        return false;
      const key = JSON.stringify([provider, model, effort]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });
}

function timestamp(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(value))
    return Date.parse(value) / 1000;
  return NaN;
}

export function verifyRank(raw: string, history: unknown, now: number): RoleRoutingView["rank"] {
  try {
    // Router writes sorted, compact JSON. Preserve its numeric spelling, including Python floats.
    const numbers = new WeakMap<object, Map<string, string>>();
    const value: unknown = JSON.parse(
      raw,
      function (this: object, key, item: unknown, context?: { source?: string }) {
        if (typeof item === "number" && context?.source) {
          const entries = numbers.get(this) ?? new Map<string, string>();
          entries.set(key, context.source);
          numbers.set(this, entries);
        }
        return item;
      },
    );
    function encode(item: unknown, parent: object, key: string): string {
      if (Array.isArray(item))
        return (
          "[" +
          item.map((child: unknown, index) => encode(child, item, String(index))).join(",") +
          "]"
        );
      if (item !== null && typeof item === "object") {
        return (
          "{" +
          Object.entries(item)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(
              ([childKey, child]: [string, unknown]) =>
                JSON.stringify(childKey) + ":" + encode(child, item, childKey),
            )
            .join(",") +
          "}"
        );
      }
      return (
        numbers.get(parent)?.get(key) ??
        JSON.stringify(item).replace(
          /[^\x20-\x7e]/g,
          (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
        )
      );
    }
    const parsed = record(value);
    if (
      Object.keys(parsed).sort().join(",") !==
        "acceptedAt,acceptedBy,generatedAt,kinds,sha256,window" ||
      raw !== encode(parsed, {}, "") + "\n"
    )
      return unavailable;
    const { acceptedAt, acceptedBy, generatedAt, kinds, sha256, window } = parsed;
    const accepted = timestamp(acceptedAt);
    const generated = timestamp(generatedAt);
    if (
      !(generated <= now && accepted >= Math.max(generated, now - ttlSeconds) && accepted <= now) ||
      typeof acceptedBy !== "string" ||
      !acceptedBy ||
      typeof window !== "number" ||
      !Number.isInteger(window) ||
      window < 1 ||
      window > 90 ||
      !validateKinds(kinds)
    )
      return unavailable;
    const payload = ["generatedAt", "kinds", "window"]
      .map((key) => JSON.stringify(key) + ":" + encode(parsed[key], parsed, key))
      .join(",");
    if (sha256 !== digest("{" + payload + "}")) return unavailable;
    const rows = record(history).history;
    const receipt = Array.isArray(rows) ? record(rows.at(-1)) : {};
    if (
      receipt.event !== "prepare" ||
      receipt.scope !== "rank" ||
      receipt.file !== "rank" ||
      receipt.file_sha256 !== digest(raw)
    )
      return unavailable;
    return {
      status: "verified",
      acceptedEt: formatEastern.format(accepted * 1000),
      expiresEt: formatEastern.format((accepted + ttlSeconds) * 1000),
    };
  } catch {
    return unavailable;
  }
}
