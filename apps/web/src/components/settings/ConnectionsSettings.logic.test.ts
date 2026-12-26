import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  resolveLocalVersionStatusLabel,
  selectDefaultHostEnvironments,
} from "./ConnectionsSettings.logic";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("selectDefaultHostEnvironments", () => {
  const local = EnvironmentId.make("env-local");
  const disabled = EnvironmentId.make("env-disabled");
  const unsupported = EnvironmentId.make("env-unsupported");

  it("keeps disabled saved hosts so Settings agrees with sidebar default routing", () => {
    const primary = {
      environmentId: local,
      entry: { enabled: true },
      connection: { phase: "connected" },
    };
    const saved = [
      { environmentId: disabled, entry: { enabled: false }, connection: { phase: "available" } },
      {
        environmentId: unsupported,
        entry: { enabled: true },
        connection: { phase: "unsupported" },
      },
    ];

    expect(
      selectDefaultHostEnvironments(primary, saved, disabled).map((env) => env.environmentId),
    ).toEqual([local, disabled]);

    expect(
      selectDefaultHostEnvironments(primary, saved, unsupported).map((env) => env.environmentId),
    ).toEqual([local, disabled, unsupported]);
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
