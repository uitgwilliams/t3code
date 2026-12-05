import { EnvironmentId } from "@t3tools/contracts";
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

  it("falls back to the local host when unset or when the configured host is gone", () => {
    expect(
      resolveDefaultEnvironmentId({
        configuredEnvironmentId: null,
        localEnvironmentId: macEnv,
        connectedEnvironmentIds: [serverEnv, macEnv],
        knownEnvironmentIds: [macEnv, serverEnv],
      }),
    ).toBe(macEnv);

    expect(
      resolveDefaultEnvironmentId({
        configuredEnvironmentId: removedEnv,
        localEnvironmentId: macEnv,
        connectedEnvironmentIds: [serverEnv],
        knownEnvironmentIds: [macEnv, serverEnv],
      }),
    ).toBe(macEnv);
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
