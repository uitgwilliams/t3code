import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";

import {
  environmentUpdateOffer,
  newerRelease,
  releasesFromFeed,
} from "./environmentUpdate.logic.ts";

describe("releasesFromFeed", () => {
  it("reads release tags from GitHub's Atom feed in order", () => {
    const feed = [
      "<entry><id>tag:github.com,2008:Repository/123/v0.0.30-nightly.20261126.1</id></entry>",
      "<entry><id>tag:github.com,2008:Repository/123/v0.0.29</id></entry>",
    ].join("");
    expect(releasesFromFeed(feed)).toEqual([
      { tag_name: "v0.0.30-nightly.20261126.1" },
      { tag_name: "v0.0.29" },
    ]);
  });
});

describe("newerRelease", () => {
  it.each([
    ["offers a newer release on the same channel", "0.0.28", [{ tag_name: "v0.0.29" }], "0.0.29"],
    ["is null when already on the newest release", "0.0.29", [{ tag_name: "v0.0.29" }], null],
    ["skips other channels", "0.0.28", [{ tag_name: "v0.0.30-nightly.20261126.1" }], undefined],
    ["skips drafts", "0.0.28", [{ tag_name: "v0.0.29", draft: true }], undefined],
  ])("%s", (_name, current, releases, expected) => {
    expect(newerRelease(current, releases)).toBe(expected);
  });
});

describe("environment update readiness", () => {
  const config: Pick<ServerConfig, "environment" | "stagedUpdate"> = {
    environment: {
      environmentId: EnvironmentId.make("test"),
      label: "Test",
      serverVersion: "0.0.28",
      platform: { os: "linux", arch: "x64" },
      capabilities: { serverSelfUpdate: "boot-service" },
    } as ServerConfig["environment"],
    stagedUpdate: { version: "0.0.29", status: "ready" },
  };
  it("uses the server's staged version without a public release check", () => {
    expect(environmentUpdateOffer(config, undefined, { status: "idle" })).toMatchObject({
      status: "ready",
      targetVersion: "0.0.29",
    });
  });
  it("keeps the managed mirror authoritative", () => {
    expect(
      environmentUpdateOffer({ ...config, updateMirror: { organization: "UIT" } }, "0.0.30", {
        status: "idle",
      })?.status,
    ).toBe("waiting-for-mirror");
  });
});
