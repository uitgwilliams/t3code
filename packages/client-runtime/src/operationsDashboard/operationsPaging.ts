import type { OperationsViewResult } from "@t3tools/contracts/operations/m1";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

type Kanban = Extract<OperationsViewResult, { _tag: "kanban" }>;
export type OperationsList = keyof Kanban["columns"] | "workers" | "blockers";
export type OperationsViewData = Exclude<
  OperationsViewResult,
  { _tag: "kanbanColumn" | "cursorMismatch" }
>;

type Page<Row> = {
  readonly items: readonly Row[];
  readonly nextCursor: string | null;
  readonly totalCount: number | null;
  readonly truncated: boolean;
};

export class OperationsReadError extends Schema.TaggedError<OperationsReadError>()(
  "OperationsReadError",
  {
    reason: Schema.Literals([
      "stale_revision",
      "disconnected",
      "page_unavailable",
      "cursor_mismatch",
    ]),
  },
) {}

function merge<Row>(previous: Page<Row> | undefined, page: Page<Row>, id: (row: Row) => string) {
  const rows = new Map(previous?.items.map((row) => [id(row), row]));
  const { nextCursor, totalCount } = page;
  for (const row of page.items) {
    if (!rows.has(id(row))) rows.set(id(row), row);
  }
  const truncated =
    nextCursor !== null || (totalCount === null ? page.truncated : rows.size !== totalCount);
  return !previous && rows.size === page.items.length && truncated === page.truncated
    ? page
    : { items: [...rows.values()], nextCursor, totalCount, truncated };
}

function operationsList(data: OperationsViewData | null, list: OperationsList) {
  if (list === "workers" || list === "blockers") return data?._tag === list ? data : undefined;
  return data?._tag === "kanban" ? data.columns[list] : undefined;
}

export const operationsHasMore = (data: OperationsViewData | null, list: OperationsList) =>
  operationsList(data, list)?.nextCursor != null;

function lists(data: OperationsViewData): readonly OperationsList[] {
  if (data._tag === "kanban") return Object.keys(data.columns) as (keyof Kanban["columns"])[];
  return data._tag === "workers" || data._tag === "blockers" ? [data._tag] : [];
}

function append(data: OperationsViewData, page: OperationsViewResult, list: OperationsList) {
  const revision = Math.min(data.revision, page.revision);
  if (data._tag === "workers" && page._tag === "workers" && list === "workers")
    return { ...data, ...merge(data, page, (row) => row.threadId), revision };
  if (data._tag === "blockers" && page._tag === "blockers" && list === "blockers")
    return { ...data, ...merge(data, page, (row) => row.id), revision };
  if (data._tag === "kanban" && page._tag === "kanbanColumn" && page.column === list) {
    const columns = {
      ...data.columns,
      [list]: merge(data.columns[list], page, (row) => row.cardKey),
    };
    return { ...data, revision, columns };
  }
  return null;
}

function firstPage(data: OperationsViewData): OperationsViewData {
  switch (data._tag) {
    case "workers": {
      const page = merge(undefined, data, (row) => row.threadId);
      return page === data ? data : { ...data, ...page };
    }
    case "blockers": {
      const page = merge(undefined, data, (row) => row.id);
      return page === data ? data : { ...data, ...page };
    }
    case "kanban":
      return {
        ...data,
        columns: {
          pending: merge(undefined, data.columns.pending, (row) => row.cardKey),
          running: merge(undefined, data.columns.running, (row) => row.cardKey),
          reviewing: merge(undefined, data.columns.reviewing, (row) => row.cardKey),
          blocked: merge(undefined, data.columns.blocked, (row) => row.cardKey),
          completed: merge(undefined, data.columns.completed, (row) => row.cardKey),
        },
      };
    default:
      return data;
  }
}

export const readOperationsPages = Effect.fn("Operations.readPages")(function* <E, R>(
  read: (cursor?: string) => Effect.Effect<OperationsViewResult, E, R>,
  loaded: ReadonlyMap<OperationsList, number>,
  more: {
    readonly data: OperationsViewData;
    readonly list: OperationsList;
    readonly restart: boolean;
  } | null,
) {
  const desired = new Map(loaded);
  const isLoad = more !== null;
  if (more) desired.set(more.list, (desired.get(more.list) ?? 1) + 1);
  if (more?.restart) more = null;
  let cursorRetried = false;
  let countRetried = false;
  for (;;) {
    const first = more?.data ?? (yield* read());
    let mismatch = first._tag === "cursorMismatch";
    if (first._tag === "kanbanColumn" || (isLoad && first._tag === "unavailable"))
      return yield* new OperationsReadError({ reason: "page_unavailable" });
    if (first._tag === "unavailable") return { data: first, counts: loaded };
    if (first._tag !== "cursorMismatch") {
      let data = more ? first : firstPage(first);
      const counts = more ? new Map(loaded) : new Map<OperationsList, number>();
      const requestedLists = more ? [more.list] : lists(data);
      for (const list of requestedLists) {
        let count = counts.get(list) ?? 1;
        for (; count < (desired.get(list) ?? 1); count++) {
          const cursor = operationsList(data, list)?.nextCursor;
          if (!cursor) break;
          const page = yield* read(cursor);
          if (page._tag === "cursorMismatch") {
            mismatch = true;
            break;
          }
          const next = append(data, page, list);
          if (!next) return yield* new OperationsReadError({ reason: "page_unavailable" });
          data = next;
        }
        counts.set(list, count);
        if (mismatch) break;
      }
      if (!mismatch) {
        const incomplete = requestedLists.some((list) => {
          const page = operationsList(data, list);
          return page?.nextCursor === null && page.totalCount !== null && page.truncated;
        });
        if (!incomplete || countRetried) return { data, counts };
        countRetried = true;
      }
    }
    if (mismatch && cursorRetried)
      return yield* new OperationsReadError({ reason: "cursor_mismatch" });
    cursorRetried ||= mismatch;
    more = null;
  }
});
