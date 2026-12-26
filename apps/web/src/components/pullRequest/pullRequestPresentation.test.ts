import type { PullRequestCheck } from "@t3tools/contracts/pullRequest";
import { describe, expect, it } from "vite-plus/test";

import { classifyPullRequestChecks, describePullRequestChecks } from "./pullRequestDetail.logic";
import {
  pullRequestCheckStatusLabel,
  pullRequestChecksCountLabel,
  summarizePullRequestChecks,
} from "./pullRequestPresentation";

const checks = (...statuses: ReadonlyArray<PullRequestCheck["status"]>): PullRequestCheck[] =>
  statuses.map((status) => ({ name: "ci", status, description: null, url: null }));

describe("pullRequestChecksCountLabel", () => {
  it("names the most urgent group: failed, then awaiting action, then running", () => {
    expect(
      pullRequestChecksCountLabel(
        checks("failure", "cancelled", "action-required", "pending", "success"),
      ),
    ).toBe("2 failed");
    expect(pullRequestChecksCountLabel(checks("action-required", "pending", "pending"))).toBe(
      "1 awaiting action",
    );
    expect(pullRequestChecksCountLabel(checks("pending", "pending", "success", "skipped"))).toBe(
      "2 running",
    );
  });

  it("reports a queued check consistently in summaries and individual rows", () => {
    const queued = {
      name: "CI",
      status: "pending",
      queued: true,
      description: null,
      url: null,
    } as const;
    expect(pullRequestCheckStatusLabel(queued)).toBe("Queued");
    expect(pullRequestChecksCountLabel([queued])).toBe("1 queued");
    expect(summarizePullRequestChecks([queued])).toBe("1 queued");
    expect(describePullRequestChecks([queued])).toBe("1 queued");
  });

  it("shows nothing once no check is failed, waiting or running", () => {
    expect(pullRequestChecksCountLabel(checks("success", "skipped", "neutral"))).toBeNull();
    expect(pullRequestChecksCountLabel([])).toBeNull();
  });

  it("treats skipped-only and draft pull requests truthfully instead of passing", () => {
    expect(classifyPullRequestChecks(checks("skipped", "skipped"))).toBe("skipped");
    expect(classifyPullRequestChecks(checks("neutral"))).toBe("skipped");
    expect(describePullRequestChecks(checks("skipped", "skipped"))).toBe("Checks skipped");
    expect(summarizePullRequestChecks(checks("skipped", "skipped"))).toBe("Checks skipped");
    expect(describePullRequestChecks(checks("neutral"))).toBe("Checks skipped");
    expect(summarizePullRequestChecks(checks("neutral"))).toBe("Checks skipped");

    expect(classifyPullRequestChecks([], { isDraft: true })).toBe("draft");
    expect(classifyPullRequestChecks(checks("skipped", "skipped"), { isDraft: true })).toBe(
      "draft",
    );
    expect(describePullRequestChecks([], undefined, { isDraft: true })).toBe(
      "Draft: CI runs when ready",
    );
    expect(
      describePullRequestChecks(checks("skipped", "skipped"), undefined, { isDraft: true }),
    ).toBe("Draft: CI runs when ready");
    expect(
      summarizePullRequestChecks(checks("skipped", "skipped"), undefined, { isDraft: true }),
    ).toBe("Draft: CI runs when ready");
    expect(describePullRequestChecks(checks("failure"), undefined, { isDraft: true })).toBe(
      "1 of 1 failing",
    );
  });
});
