import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { describe, expect, it } from "vite-plus/test";

import { resolveDefaultEnvironmentId } from "./environments";

const serverEnv = EnvironmentId.make("env-server");
const macEnv = EnvironmentId.make("env-mac");
const removedEnv = EnvironmentId.make("env-removed");

describe("resolveDefaultEnvironmentId", () => {
  it("uses the configured default host when known, even if offline", () => {
    expect(
      resolveDefaultEnvironmentId({
        configuredEnvironmentId: serverEnv,
        localEnvironmentId: macEnv,
        connectedEnvironmentIds: [macEnv],
        knownEnvironmentIds: [macEnv, serverEnv],
      }),
    ).toBe(serverEnv);
  });

  const machineKindByEnvironmentId = new Map<EnvironmentId, EnvironmentMachineKind>([
    [macEnv, "laptop"],
    [serverEnv, "server"],
  ]);

  it.each([
    {
      configuredEnvironmentId: null,
      connectedEnvironmentIds: [macEnv, serverEnv],
      expected: serverEnv,
    },
    {
      configuredEnvironmentId: removedEnv,
      connectedEnvironmentIds: [macEnv, serverEnv],
      expected: serverEnv,
    },
    { configuredEnvironmentId: null, connectedEnvironmentIds: [macEnv], expected: macEnv },
    { configuredEnvironmentId: macEnv, connectedEnvironmentIds: [serverEnv], expected: macEnv },
  ])(
    "resolves $expected with configured host $configuredEnvironmentId and connected hosts $connectedEnvironmentIds",
    ({ configuredEnvironmentId, connectedEnvironmentIds, expected }) => {
      expect(
        resolveDefaultEnvironmentId({
          configuredEnvironmentId,
          localEnvironmentId: macEnv,
          connectedEnvironmentIds,
          knownEnvironmentIds: [macEnv, serverEnv],
          machineKindByEnvironmentId,
        }),
      ).toBe(expected);
    },
  );

  it("skips a connected host with unloaded config when looking for a server", () => {
    expect(
      resolveDefaultEnvironmentId({
        configuredEnvironmentId: null,
        localEnvironmentId: macEnv,
        connectedEnvironmentIds: [macEnv, removedEnv, serverEnv],
        knownEnvironmentIds: [macEnv, removedEnv, serverEnv],
        machineKindByEnvironmentId,
      }),
    ).toBe(serverEnv);
  });

  it("falls back to the first connected host when there is no local host", () => {
    expect(
      resolveDefaultEnvironmentId({
        configuredEnvironmentId: null,
        localEnvironmentId: null,
        connectedEnvironmentIds: [serverEnv, macEnv],
        knownEnvironmentIds: [serverEnv, macEnv],
      }),
    ).toBe(serverEnv);

    expect(
      resolveDefaultEnvironmentId({
        configuredEnvironmentId: null,
        localEnvironmentId: null,
        connectedEnvironmentIds: [],
        knownEnvironmentIds: [],
      }),
    ).toBeNull();
  });
});
