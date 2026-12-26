// oxlint-disable-next-line effecttsgo/node-builtin-import -- Cursor positions are compared synchronously during sorting.
import * as NodeCrypto from "node:crypto";
import {
  OPERATIONS_CURSOR_MAX_LENGTH,
  type OperationsViewInput,
} from "@t3tools/contracts/operations/common";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
export const summaryBudget = 32 * 1024 - 1024;
export const encodedBytes = bytes;

export const columns = ["pending", "running", "reviewing", "blocked", "completed"] as const;
const List = Schema.Literals([...columns, "workers", "blockers"]);
type List = typeof List.Type;
const Position = Schema.Tuple([Schema.Int, Schema.Int, Schema.String]);
type Position = typeof Position.Type;
const Cursor = Schema.Struct({
  v: Schema.Literal(1),
  requestHash: Schema.String,
  list: List,
  position: Position,
});
type Cursor = typeof Cursor.Type;
const isCursor = Schema.is(Cursor);

const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
export const viewRequestHash = (environmentId: EnvironmentId, input: OperationsViewInput) =>
  hash(
    JSON.stringify([environmentId, input.projectId ?? null, input.window ?? "24h", input.view]),
  ).slice(0, 16);

export function decodeViewCursor(
  token: string,
  requestHash: string,
  view: OperationsViewInput["view"],
) {
  if (token.length > OPERATIONS_CURSOR_MAX_LENGTH || !/^[\w-]+$/.test(token)) return null;
  try {
    const buffer = Buffer.from(token, "base64url");
    if (buffer.toString("base64url") !== token) return null;
    const cursor: unknown = JSON.parse(buffer.toString("utf8"));
    if (!isCursor(cursor) || cursor.requestHash !== requestHash) return null;
    if (
      view === "kanban"
        ? cursor.list === "workers" || cursor.list === "blockers"
        : cursor.list !== view
    )
      return null;
    return cursor;
  } catch {
    return null;
  }
}

export function rowPosition(date: string, id: string, group = 0): Position {
  const at = Date.parse(date);
  // Source identifiers can be unbounded. Keep their cursor representation within the wire limit.
  const key = id.length <= 99 || bytes(id) <= 600 ? `0${id}` : `1${hash(JSON.stringify(id))}`;
  return [group, Number.isFinite(at) ? at : Number.MIN_SAFE_INTEGER, key];
}

export function comparePosition(
  [leftGroup, leftAt, leftId]: Position,
  [rightGroup, rightAt, rightId]: Position,
) {
  return (
    leftGroup - rightGroup || rightAt - leftAt || (leftId < rightId ? -1 : leftId > rightId ? 1 : 0)
  );
}

type Page<Row> = {
  totalCount: number | null;
  nextCursor: string | null;
  truncated: boolean;
  items: Row[];
};

export function viewPage<Row>(totalCount: number | null): Page<Row> {
  return { totalCount, nextCursor: null, truncated: true, items: [] };
}

const maxRowBytes = 8 * 1024;
type DisplayText = { title: string; branch?: string; model?: string; effort?: string };

function fitRow<Row extends DisplayText>(row: Row, size: number) {
  const fields = ["title", "branch", "model", "effort"] as const;
  const keys = fields.filter((key) => row[key] !== undefined);
  const empty = { ...row, ...Object.fromEntries(keys.map((key) => [key, ""])) };
  const minimum = bytes(empty) + 1;
  if (minimum > maxRowBytes) return { item: empty, size: minimum };
  const entries = keys.map((key) => ({ key, points: Array.from(row[key]!) }));
  let limit = Math.max(...entries.map(({ points }) => points.length));
  let item = row;
  while (size > maxRowBytes) {
    limit = Math.floor(limit / 2);
    if (limit === 0) return { item: empty, size: minimum };
    item = {
      ...row,
      ...Object.fromEntries(
        entries.map(({ key, points }) => [key, points.slice(0, limit).join("")]),
      ),
    };
    size = bytes(item) + 1;
  }
  return { item, size };
}

export function fitViewRows<Row extends DisplayText>(
  view: unknown,
  lists: readonly {
    page: Page<Row>;
    candidates: readonly Row[];
    list: List;
    position: (row: Row) => Position;
    limit?: number;
  }[],
  requestHash: string,
  cursor: Cursor | null = null,
) {
  const states = lists.map((list) => {
    const start =
      cursor === null
        ? 0
        : list.candidates.findIndex(
            (row) => comparePosition(list.position(row), cursor.position) > 0,
          );
    return { ...list, offset: start < 0 ? list.candidates.length : start, start };
  });
  const active = states.filter(({ offset, candidates }) => offset < candidates.length);
  let remaining = 96 * 1024 - 1024 - bytes(view) - active.length * OPERATIONS_CURSOR_MAX_LENGTH;
  // Allocate rows in rounds and stop before a later row could overtake an earlier one.
  while (active.length > 0) {
    for (let i = 0; i < active.length;) {
      const list = active[i]!;
      const row = list.candidates[list.offset]!;
      const initial = bytes(row) + 1;
      const { item, size } =
        initial > maxRowBytes ? fitRow(row, initial) : { item: row, size: initial };
      const noRoom =
        size <= maxRowBytes && (size > remaining || list.page.items.length === list.limit);
      if (!noRoom) {
        list.offset++;
        if (size <= maxRowBytes) {
          list.page.items.push(item);
          remaining -= size;
        }
      }
      if (noRoom || list.offset === list.candidates.length) {
        active.splice(i, 1);
      } else {
        i++;
      }
    }
  }
  for (const { page, candidates, list, position, offset, start } of states) {
    if (offset > start && offset < candidates.length) {
      page.nextCursor = Buffer.from(
        JSON.stringify({
          v: 1,
          requestHash,
          list,
          position: position(candidates[offset - 1]!),
        } satisfies Cursor),
      ).toString("base64url");
    }
    page.truncated = page.totalCount !== page.items.length;
  }
}
