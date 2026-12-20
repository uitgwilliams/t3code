const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
export const summaryBudget = 32 * 1024 - 1024;
export const encodedBytes = bytes;

type Page<Row> = {
  totalCount: number | null;
  nextCursor: null;
  truncated: boolean;
  items: Row[];
};

export function viewPage<Row>(totalCount: number | null): Page<Row> {
  return { totalCount, nextCursor: null, truncated: true, items: [] };
}

type DisplayText = { title: string; branch?: string; model?: string; effort?: string };

export function fitViewRows<Row extends DisplayText>(
  view: unknown,
  lists: readonly { page: Page<Row>; candidates: readonly Row[] }[],
) {
  let remaining = 96 * 1024 - 1024 - bytes(view);
  const active = lists
    .filter(({ candidates }) => candidates.length > 0)
    .map((list) => ({
      ...list,
      offset: 0,
    }));
  // Allocate rows in rounds and stop before a later row could overtake an earlier one.
  while (active.length > 0) {
    for (const list of active) {
      const row = list.candidates[list.offset]!;
      let item = row;
      let size = bytes(item) + 1;
      if (list.offset === 0 && size > Math.floor(remaining / active.length)) {
        const allowance = Math.floor(remaining / active.length);
        const fields = ["title", "branch", "model", "effort"] as const;
        const entries = fields.flatMap((key) => {
          const text = row[key];
          return text === undefined ? [] : [{ key, points: Array.from(text) }];
        });
        let limit = Math.max(...entries.map(({ points }) => points.length));
        while (limit > 0 && size > allowance) {
          limit = Math.floor(limit / 2);
          item = {
            ...row,
            ...Object.fromEntries(
              entries.map(({ key, points }) => [key, points.slice(0, limit).join("")]),
            ),
          };
          size = bytes(item) + 1;
        }
      }
      const allowance = list.offset === 0 ? Math.floor(remaining / active.length) : remaining;
      if (size <= allowance) {
        list.page.items.push(item);
        remaining -= size;
        list.offset++;
      } else {
        list.offset = list.candidates.length;
      }
    }
    for (let i = active.length - 1; i >= 0; i--) {
      if (active[i]!.offset === active[i]!.candidates.length) active.splice(i, 1);
    }
  }
  for (const { page } of lists) page.truncated = page.totalCount !== page.items.length;
}
