import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { formatExactSeconds } from "./formatElapsed";

describe("formatExactSeconds", () => {
  it.each([
    [1.5e-7, "1.5e-7s"],
    [1e-7, "1e-7s"],
    [5e-324, "5e-324s"],
    [1e21, "1e+21s"],
    [0, "0s"],
    [0.000001, "0.000001s"],
    [59, "59s"],
    [90.5, "1m 30.5s"],
    [3600, "1h 00m 00s"],
    [3661.25, "1h 01m 01.25s"],
    [315_359_999.125, "87599h 59m 59.125s"],
    [315_360_000, "87600h 00m 00s"],
  ])("writes %s seconds as %s", (totalSeconds, expected) => {
    expect(formatExactSeconds(totalSeconds, mSource)).toBe(expected);
  });
});
