import { expect, it } from "vite-plus/test";
import { readSearchQueryHistory, rememberSearchQuery } from "./searchQueryHistory.ts";

it("trims a new search and places it first", () => {
  expect(rememberSearchQuery(["older"], "  newer  ")).toEqual(["newer", "older"]);
});

it("returns the same history for an empty or spaces-only search", () => {
  const history = ["alpha", "beta"];
  expect(rememberSearchQuery(history, "")).toBe(history);
  expect(rememberSearchQuery(history, "   ")).toBe(history);
  expect(history).toEqual(["alpha", "beta"]);
});

it("moves a repeated older search to the front once", () => {
  expect(rememberSearchQuery(["alpha", "beta", "gamma"], "  beta  ")).toEqual([
    "beta",
    "alpha",
    "gamma",
  ]);
});

it("keeps ten searches and drops the oldest", () => {
  const history = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
  expect(rememberSearchQuery(history, "eleven")).toEqual([
    "eleven",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
  ]);
});

it("does not change the array passed in", () => {
  const history = ["alpha", "beta"];
  rememberSearchQuery(history, "gamma");
  expect(history).toEqual(["alpha", "beta"]);
});

it("returns an empty list for a value that is not an array", () => {
  expect(readSearchQueryHistory("alpha")).toEqual([]);
  expect(readSearchQueryHistory(null)).toEqual([]);
});

it("leaves out non-text and blank entries", () => {
  expect(readSearchQueryHistory(["alpha", 42, null, "", "   ", "beta"])).toEqual(["alpha", "beta"]);
});

it("trims entries and keeps the first of duplicates after trimming", () => {
  expect(readSearchQueryHistory([" alpha ", "beta", "alpha"])).toEqual(["alpha", "beta"]);
});

it("cuts more than ten valid entries to the first ten", () => {
  expect(
    readSearchQueryHistory([
      "   ",
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
      "eleven",
      "twelve",
    ]),
  ).toEqual(["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]);
});
