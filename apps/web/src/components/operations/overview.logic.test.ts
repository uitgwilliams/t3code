import { expect, it } from "vite-plus/test";
import type { EnvironmentPresentation } from "../../state/environments";
import { offersOperations, readOperationsSearch } from "./overview.logic";

it.each([
  ["connected", true, ["overview"], true],
  ["connected", true, ["workers"], false],
  ["connected", false, ["overview"], false],
  ["reconnecting", true, ["overview"], false],
  ["connected", undefined, [], false],
] as const)(
  "gates discovery on connection %s, read %s and views %j",
  (phase, read, views, shown) => {
    const environment = {
      connection: { phase },
      serverConfig: {
        environment: {
          capabilities: { operations: read === undefined ? undefined : { read, views } },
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
