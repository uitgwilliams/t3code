import { expect, it } from "vite-plus/test";

import { decodeViewCursor, fitViewRows, rowPosition, viewPage } from "./viewBudget.ts";

it("advances over oversized rows and measures their irreducible payload once", () => {
  let measurements = 0;
  const large = {
    toJSON() {
      measurements++;
      return "x".repeat(8192);
    },
  };
  const position = (row: { id: string }) => rowPosition("1970-01-01T00:00:00Z", row.id);
  const candidates = [
    { id: "a", title: "first", payload: null },
    { id: "b", title: "oversized".repeat(4096), payload: large },
    { id: "c", title: "second", payload: null },
    { id: "d", title: "oversized".repeat(4096), payload: large },
  ];
  const first = viewPage<(typeof candidates)[number]>(4);
  const list = { list: "workers", limit: 1, position, candidates } as const;
  fitViewRows(first, [{ ...list, page: first }], "hash");
  expect(measurements).toBe(2);
  expect(first.items).toEqual([candidates[0]]);
  const cursor = decodeViewCursor(first.nextCursor!, "hash", "workers");
  expect(cursor?.position).toEqual(position(candidates[1]!));

  const second = viewPage<(typeof candidates)[number]>(4);
  fitViewRows(second, [{ ...list, page: second }], "hash", cursor);
  expect(measurements).toBe(4);
  expect(second).toMatchObject({ items: [candidates[2]], truncated: true, nextCursor: null });
});
