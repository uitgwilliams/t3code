// oxlint-disable effecttsgo/node-builtin-import -- The wire protocol requires synchronous HMAC and constant-time comparisons.
import * as NodeCrypto from "node:crypto";

export function parseDeskJson(bytes: Uint8Array): Record<string, unknown> {
  const input = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const token =
    /[\x20\t\r\n]*("(?:[^"\\\x00-\x1F]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|[{}[\]:,]|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
  let offset = 0;
  const invalid = () => new Error("Invalid Desk JSON.");
  const next = () => {
    token.lastIndex = offset;
    const match = token.exec(input);
    if (!match?.[1]) throw invalid();
    offset = token.lastIndex;
    return match[1];
  };
  const parseValue = (part: string, depth: number): unknown => {
    if (depth > 64) throw invalid();
    if (part === "{") {
      const entries = new Map<string, unknown>();
      let keyToken = next();
      if (keyToken !== "}") {
        for (;;) {
          if (!keyToken.startsWith('"')) throw invalid();
          const key: string = JSON.parse(keyToken);
          if (entries.has(key) || next() !== ":") throw invalid();
          entries.set(key, parseValue(next(), depth + 1));
          const end = next();
          if (end === "}") break;
          if (end !== ",") throw invalid();
          keyToken = next();
        }
      }
      return Object.fromEntries(entries);
    }
    if (part === "[") {
      const values: unknown[] = [];
      let item = next();
      if (item !== "]") {
        for (;;) {
          values.push(parseValue(item, depth + 1));
          const end = next();
          if (end === "]") break;
          if (end !== ",") throw invalid();
          item = next();
        }
      }
      return values;
    }
    const primitive: unknown = JSON.parse(part);
    if (typeof primitive === "number" && !Number.isFinite(primitive)) throw invalid();
    return primitive;
  };
  const start = next();
  if (start !== "{") throw invalid();
  const value = parseValue(start, 0) as Record<string, unknown>;
  if (!/^[\x20\t\r\n]*$/.test(input.slice(offset))) throw invalid();
  return value;
}

export function canonicalDeskJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalDeskJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalDeskJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

export const deskSha256 = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
export const deskMac = (key: Buffer, value: string) =>
  NodeCrypto.createHmac("sha256", key).update(value).digest("hex");
