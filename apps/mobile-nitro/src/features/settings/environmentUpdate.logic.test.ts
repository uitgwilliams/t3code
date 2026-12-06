import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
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
  it("offers a newer release on the same channel", () => {
    expect(newerRelease("0.0.28", [{ tag_name: "v0.0.29" }])).toBe("0.0.29");
  });

  it("is null when the environment already runs the newest release", () => {
    expect(newerRelease("0.0.29", [{ tag_name: "v0.0.29" }])).toBeNull();
  });

  it("is undefined when no release on the channel is listed", () => {
    expect(newerRelease("0.0.28", [{ tag_name: "v0.0.30-nightly.20261126.1" }])).toBeUndefined();
    expect(newerRelease("0.0.28", [{ tag_name: "v0.0.29", draft: true }])).toBeUndefined();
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
