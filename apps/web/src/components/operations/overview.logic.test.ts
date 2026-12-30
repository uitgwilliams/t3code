import { expect, it } from "vite-plus/test";
import type { EnvironmentPresentation } from "../../state/environments";
import {
  freshnessOverride,
  leadThreadState,
  offersOperations,
  progressCoverage,
  readOperationsSearch,
} from "./overview.logic";

it.each([
  ["connected", true, ["overview"], true, false],
  ["connected", true, ["workers"], true, true],
  ["connected", false, ["workers"], false, true],
  ["connected", true, ["workers"], false, false],
  ["connected", false, ["overview"], false, false],
  ["reconnecting", true, ["overview"], false, false],
  ["connected", undefined, [], false, false],
] as const)(
  "gates discovery on connection %s, read %s and views %j",
  (phase, read, views, shown, feed) => {
    const environment = {
      connection: { phase },
      serverConfig: {
        environment: {
          capabilities: { operations: read === undefined ? undefined : { read, views, feed } },
        },
      },
    } as unknown as EnvironmentPresentation;
    expect(offersOperations(environment)).toBe(shown);
  },
);

it("round-trips a valid filter and rejects unsupported search values", () => {
  const search = { env: "remote", project: "workspace", window: "7d" };
  expect(readOperationsSearch(Object.fromEntries(new URLSearchParams(search)))).toEqual(search);
  expect(readOperationsSearch({ env: 4, project: "  ", window: ["7d"] })).toEqual({
    env: undefined,
    project: undefined,
    window: undefined,
  });
  expect(readOperationsSearch({ window: "24h" }).window).toBeUndefined();
});

it.each([
  ["connecting", false, "hidden"],
  ["loading", false, "hidden"],
  ["error", false, "hidden"],
  ["error", true, "stale"],
  ["disconnected", true, "disconnected"],
  ["ready", true, null],
] as const)(
  "uses the right freshness override for %s with data=%s",
  (status, hasSources, expected) => {
    expect(freshnessOverride(status, hasSources)).toBe(expected);
  },
);

it.each([
  ["unavailable", false, "unknown"],
  ["not_covered", true, "unknown"],
  ["covered", false, "none"],
  ["covered", true, "known"],
  ["partial", false, "unknown"],
] as const)(
  "respects %s PM thread coverage when an id is present=%s",
  (coverage, hasThread, expected) => {
    expect(leadThreadState(coverage, hasThread)).toBe(expected);
  },
);

it.each([
  ["covered", [0, 2], "complete"],
  ["partial", [0, 2], "partial"],
  ["partial", [0, null], "unknown"],
  ["unavailable", [0, 2], "unknown"],
] as const)("distinguishes %s progress with counts %j", (coverage, counts, expected) => {
  expect(progressCoverage(coverage, counts)).toBe(expected);
});
