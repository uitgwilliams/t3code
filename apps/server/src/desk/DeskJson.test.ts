import { expect, it } from "@effect/vitest";

import { canonicalDeskJson, parseDeskJson } from "./DeskJson.ts";

it("rejects duplicate decoded keys, invalid UTF-8 and trailing data", () => {
  for (const invalid of [
    Buffer.from('{"x":{"a":1,"\\u0061":2}}'),
    Buffer.from('{"x":1} true'),
    Buffer.from('{"x":NaN}'),
    Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125]),
  ]) {
    expect(() => parseDeskJson(invalid)).toThrow();
  }
  expect(canonicalDeskJson(parseDeskJson(Buffer.from(' {"z":false, "a":["Québec"]} ')))).toBe(
    '{"a":["Québec"],"z":false}',
  );
});
