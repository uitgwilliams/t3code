import type { PullRequestCheck, PullRequestDetail } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  advanceObservedPullRequestHead,
  classifyPullRequestChecks,
  latestPullRequestHeadUpdatedAt,
  pullRequestCheckDisplayName,
  pullRequestChecksRefreshIntervalMs,
  pullRequestChecksRollupState,
  resolvePullRequestDetailChecks,
  resolvePullRequestPanelChecksPolling,
  resolvePullRequestSummaryChecksState,
  shouldPollPullRequestChecks,
  shouldPollPullRequestDraftState,
} from "./pullRequestChecks.ts";

describe("pullRequestCheckDisplayName", () => {
  it.each([
    ["Test Web ${{ matrix.shard }}", "Test Web"],
    ["Build (${{ matrix.os }})", "Build"],
    ["Test ${{ matrix.os }} on (${{ matrix.version }}) release", "Test on release"],
    ["Build (ubuntu)  ()", "Build (ubuntu)  ()"],
    ["Test Web (1)", "Test Web (1)"],
    ["${{ matrix.name }}", "${{ matrix.name }}"],
    ["(${{ matrix.os }})", "(${{ matrix.os }})"],
    ["Test (${{ matrix.os }}, ${{ matrix.node }})", "Test"],
    ["Lint / ${{ matrix.pkg }}", "Lint"],
    ["Lint - ${{ matrix.pkg }}", "Lint"],
    ["Build [${{ matrix.os }}]", "Build"],
    ["Call foo() ${{ matrix.x }}", "Call foo()"],
    ["Build [] (,) ${{ matrix.os }}", "Build [] (,)"],
    ["Lint ${{ matrix.pkg }} /", "Lint /"],
    ["Build  ${{ matrix.os", "Build  ${{ matrix.os"],
    ["Build ${{ matrix.os }} ${{  matrix.node", "Build ${{  matrix.node"],
    ["Lint / ${{ matrix.a }} / ${{ matrix.b }}", "Lint"],
    ["Build ((${{ matrix.os }}))", "Build"],
    ["Build ([${{ matrix.os }}])", "Build"],
    ["Build (${{ matrix.os }}, ubuntu)", "Build (ubuntu)"],
    ["Build (ubuntu, ${{ matrix.os }})", "Build (ubuntu)"],
    ["Test (${{ matrix.a }} - ${{ matrix.b }})", "Test"],
    ["${{ matrix.os }} / test", "test"],
    ["${{ matrix.a }} - ${{ matrix.b }} / test", "test"],
    ["- ${{ matrix.a }}", "- ${{ matrix.a }}"],
    ["Deploy-${{ env.name }}", "Deploy"],
    ["Build (ubuntu ${{ matrix.node }})", "Build (ubuntu)"],
    ["Build(${{ matrix.os }}): release", "Build: release"],
    ["Lint / ${{ matrix.pkg }} on main", "Lint on main"],
  ])("formats %s as %s", (name, expected) => {
    expect(pullRequestCheckDisplayName(name)).toBe(expected);
  });
});

const detail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail =>
  ({ title: "Cache the title", state: "open", checks: [], ...overrides }) as PullRequestDetail;

describe("resolvePullRequestDetailChecks", () => {
  it("uses fresh checks for detail counts without replacing other PR fields", () => {
    const pending = (name: string): PullRequestCheck => ({
      name,
      status: "pending",
      url: null,
      description: null,
    });
    const original = detail({ checks: [pending("build"), pending("test")] });
    const checks = [pending("build"), { ...pending("test"), status: "success" as const }];
    expect(resolvePullRequestDetailChecks(original, { state: "closed", checks }, true)).toEqual({
      ...original,
      state: "closed",
      checks,
    });
    expect(resolvePullRequestDetailChecks(original, { state: "closed", checks }, false)).toBe(
      original,
    );
    expect(resolvePullRequestDetailChecks(original, null, true)).toBe(original);
    expect(resolvePullRequestDetailChecks(null, { state: "closed", checks }, true)).toBeNull();
  });

  it("keeps newer checks when an older cached detail arrives later", () => {
    const pending: PullRequestCheck = {
      name: "build",
      status: "pending",
      url: null,
      description: null,
    };
    const cached = detail({ observedAt: 1_000, checks: [pending], workflowApprovalsRequired: 1 });
    const checks = {
      state: "open" as const,
      checks: [{ ...pending, status: "success" as const }],
      observedAt: 2_000,
      workflowApprovalsRequired: 0,
    };
    const resolved = resolvePullRequestDetailChecks(cached, checks, false);
    expect(resolved?.checks).toEqual(checks.checks);
    expect(resolved?.workflowApprovalsRequired).toBe(0);
    expect(
      resolvePullRequestDetailChecks(cached, { ...checks, workflowApprovalsRequired: 2 }, false)
        ?.workflowApprovalsRequired,
    ).toBe(2);
    expect(resolved?.observedAt).toBe(1_000);
    expect(
      resolvePullRequestDetailChecks(cached, { state: checks.state, checks: checks.checks }, true)
        ?.workflowApprovalsRequired,
    ).toBe(0);
    expect(
      resolvePullRequestDetailChecks(
        cached,
        {
          state: checks.state,
          checks: [{ ...pending, status: "action-required", placeholder: true }],
        },
        true,
      )?.workflowApprovalsRequired,
    ).toBe(1);
    const refreshed = detail({ observedAt: 3_000, checks: [pending] });
    expect(resolvePullRequestDetailChecks(refreshed, checks, true)).toBe(refreshed);
  });

  it("keeps merged details settled while applying newer checks", () => {
    const merged = detail({ state: "merged", observedAt: 1_000 });
    const checks = [{ name: "build", status: "success" as const, url: null, description: null }];
    expect(
      resolvePullRequestDetailChecks(merged, { state: "open", observedAt: 2_000, checks }, true),
    ).toEqual({ ...merged, checks });
  });
});

describe("pullRequestChecksRefreshIntervalMs", () => {
  const check = (status: PullRequestCheck["status"]): PullRequestCheck => ({
    name: status,
    status,
    url: null,
    description: null,
  });

  it("uses the tighter poll only while checks are pending or awaiting action", () => {
    expect(pullRequestChecksRefreshIntervalMs([check("pending")])).toBe(45_000);
    expect(pullRequestChecksRefreshIntervalMs([check("action-required")])).toBe(45_000);
    expect(pullRequestChecksRefreshIntervalMs([])).toBe(120_000);
    expect(pullRequestChecksRefreshIntervalMs([check("skipped")])).toBe(60_000);
    expect(pullRequestChecksRefreshIntervalMs([check("success")])).toBe(60_000);
  });

  it("classifies skipped, draft, empty, and active check sets consistently", () => {
    expect(classifyPullRequestChecks([])).toBe("none");
    expect(classifyPullRequestChecks([check("skipped"), check("skipped")])).toBe("skipped");
    expect(classifyPullRequestChecks([check("neutral")])).toBe("skipped");
    expect(classifyPullRequestChecks([check("success"), check("skipped")])).toBe("passing");
    expect(classifyPullRequestChecks([], { isDraft: true })).toBe("draft");
    expect(classifyPullRequestChecks([check("skipped"), check("neutral")], { isDraft: true })).toBe(
      "draft",
    );
    expect(classifyPullRequestChecks([check("failure")], { isDraft: true })).toBe("failing");
    expect(classifyPullRequestChecks([check("pending")], { isDraft: true })).toBe("pending");
    expect(classifyPullRequestChecks([check("success")], { isDraft: true })).toBe("passing");
    expect(pullRequestChecksRollupState([check("skipped"), check("neutral")])).toBeNull();
    expect(pullRequestChecksRollupState([])).toBeNull();
    expect(pullRequestChecksRollupState([check("success"), check("skipped")])).toBe("passing");
  });

  it("keeps polling open PRs with empty CI on a slow cadence and stops only for closed/merged or drafts", () => {
    const now = Date.parse("2026-11-27T19:00:00Z");
    expect(shouldPollPullRequestChecks({ checks: [], loaded: false })).toBe(true);
    expect(shouldPollPullRequestChecks({ checks: [], loaded: true })).toBe(true);
    expect(
      shouldPollPullRequestChecks({
        state: "open",
        checks: [],
        loaded: true,
        observedAt: now,
        headUpdatedAt: "2026-11-27T18:59:30Z",
      }),
    ).toBe(true);
    expect(
      shouldPollPullRequestChecks({
        state: "open",
        checks: [],
        loaded: true,
        observedAt: now,
        headUpdatedAt: "2026-11-27T18:56:00Z",
      }),
    ).toBe(true);
    expect(
      shouldPollPullRequestChecks({
        state: "merged",
        checks: [],
        loaded: true,
        observedAt: now,
        headUpdatedAt: "2026-11-27T18:59:30Z",
      }),
    ).toBe(false);
    expect(
      shouldPollPullRequestChecks({
        state: "closed",
        checks: [check("pending")],
        loaded: true,
      }),
    ).toBe(false);
    expect(shouldPollPullRequestChecks({ checks: [], loaded: false, isDraft: true })).toBe(false);
    expect(
      shouldPollPullRequestChecks({ checks: [check("skipped")], loaded: true, isDraft: true }),
    ).toBe(false);
    expect(
      shouldPollPullRequestChecks({ checks: [check("pending")], loaded: true, isDraft: true }),
    ).toBe(true);
    expect(shouldPollPullRequestChecks({ checks: [check("skipped")], loaded: true })).toBe(true);
    expect(shouldPollPullRequestChecks({ checks: [check("success")], loaded: true })).toBe(true);
  });

  it("backs off empty-head polling during the fresh-head grace window then settles to slow poll", () => {
    const now = Date.parse("2026-11-27T19:00:00Z");
    expect(
      pullRequestChecksRefreshIntervalMs([], {
        loaded: true,
        observedAt: now,
        headUpdatedAt: "2026-11-27T18:59:30Z",
      }),
    ).toBe(45_000);
    expect(
      pullRequestChecksRefreshIntervalMs([], {
        loaded: true,
        observedAt: now,
        headUpdatedAt: "2026-11-27T18:58:00Z",
      }),
    ).toBe(90_000);
    expect(
      pullRequestChecksRefreshIntervalMs([], {
        loaded: true,
        observedAt: now,
        headUpdatedAt: "2026-11-27T18:56:00Z",
      }),
    ).toBe(120_000);
  });

  it("keeps slow draft PR state refreshes enabled until checks run or the PR leaves draft", () => {
    expect(shouldPollPullRequestDraftState({ state: "open", isDraft: true, checks: [] })).toBe(
      true,
    );
    expect(
      shouldPollPullRequestDraftState({
        state: "open",
        isDraft: true,
        checks: [check("skipped")],
      }),
    ).toBe(true);
    expect(
      shouldPollPullRequestDraftState({
        state: "open",
        isDraft: true,
        checks: [check("pending")],
      }),
    ).toBe(false);
    expect(shouldPollPullRequestDraftState({ state: "open", isDraft: false, checks: [] })).toBe(
      false,
    );
    expect(shouldPollPullRequestDraftState({ state: "closed", isDraft: true, checks: [] })).toBe(
      false,
    );
  });

  it("prefers full check classification over summary rollup when checks are loaded", () => {
    expect(
      resolvePullRequestSummaryChecksState({
        state: "open",
        isDraft: true,
        checksState: null,
      }),
    ).toBeNull();
    expect(
      resolvePullRequestSummaryChecksState({
        state: "open",
        isDraft: true,
        checksState: "failing",
      }),
    ).toBe("failing");
    expect(
      resolvePullRequestSummaryChecksState({
        state: "open",
        isDraft: false,
        checksState: "passing",
      }),
    ).toBe("passing");
    expect(
      resolvePullRequestSummaryChecksState({
        state: "open",
        isDraft: false,
        checksState: "passing",
        checks: [check("skipped"), check("skipped")],
      }),
    ).toBeNull();
    expect(
      resolvePullRequestSummaryChecksState({
        state: "open",
        isDraft: true,
        checksState: "passing",
        checks: [check("success")],
      }),
    ).toBe("passing");
  });

  it("resolves panel checks polling across head timing, providers, and refreshability", () => {
    expect(
      latestPullRequestHeadUpdatedAt(
        "2026-11-27T17:00:00Z",
        "2026-11-27T18:59:30Z",
        "2026-11-27T18:00:00Z",
      ),
    ).toBe("2026-11-27T18:59:30Z");
    expect(latestPullRequestHeadUpdatedAt(null, undefined, "")).toBeUndefined();

    const now = Date.parse("2026-11-27T19:00:00Z");
    expect(
      pullRequestChecksRefreshIntervalMs([], {
        provider: "azure-devops",
        observedAt: now,
        headUpdatedAt: "2026-11-27T18:00:00Z",
      }),
    ).toBe(45_000);
    expect(
      pullRequestChecksRefreshIntervalMs([], {
        provider: "tanstack-source",
        observedAt: now,
        headUpdatedAt: "2026-11-27T18:00:00Z",
      }),
    ).toBe(45_000);

    const shaA = "a".repeat(40);
    const shaB = "b".repeat(40);
    const initialHead = advanceObservedPullRequestHead(
      { scopeKey: "pr#1", headSha: undefined, changedAt: undefined },
      { scopeKey: "pr#1", headSha: shaA, observedAt: now },
    );
    expect(initialHead).toEqual({ scopeKey: "pr#1", headSha: shaA, changedAt: undefined });
    const pushedHead = advanceObservedPullRequestHead(initialHead, {
      scopeKey: "pr#1",
      headSha: shaB,
      observedAt: now + 120_000,
    });
    expect(pushedHead).toEqual({ scopeKey: "pr#1", headSha: shaB, changedAt: now + 120_000 });
    expect(
      advanceObservedPullRequestHead(pushedHead, {
        scopeKey: "pr#1",
        headSha: shaB,
        observedAt: now + 165_000,
      }),
    ).toBe(pushedHead);

    expect(
      resolvePullRequestPanelChecksPolling({
        state: "open",
        isDraft: false,
        provider: "github",
        checks: [],
        checksObservedAt: now,
        headUpdatedAt: "2026-11-27T18:50:00Z",
        checksHeadSha: shaA,
        checksUpdatedAt: "2026-11-27T18:50:00Z",
      }),
    ).toEqual({ pollDraftState: false, intervalMs: 120_000 });

    expect(
      resolvePullRequestPanelChecksPolling({
        state: "open",
        isDraft: false,
        provider: "github",
        checks: [],
        checksObservedAt: now,
        headUpdatedAt: "2026-11-27T18:58:00Z",
        checksHeadSha: shaA,
        checksUpdatedAt: "2026-11-27T18:58:00Z",
      }),
    ).toEqual({ pollDraftState: false, intervalMs: 90_000 });

    // A new SHA first seen 110s after the push restarts 45s polling from first observation.
    expect(
      resolvePullRequestPanelChecksPolling({
        state: "open",
        isDraft: false,
        provider: "github",
        checks: [],
        checksObservedAt: now,
        headUpdatedAt: "2026-11-27T18:58:10Z",
        checksHeadSha: shaB,
        checksUpdatedAt: "2026-11-27T18:58:10Z",
        headObservedAt: now,
      }),
    ).toEqual({ pollDraftState: false, intervalMs: 45_000 });

    // Checks without their own observedAt must not borrow detail.observedAt to back off.
    expect(
      resolvePullRequestPanelChecksPolling({
        state: "open",
        isDraft: false,
        provider: "github",
        checks: [],
        observedAt: now,
        headUpdatedAt: "2026-11-27T18:50:00Z",
        checksHeadSha: shaA,
        checksUpdatedAt: "2026-11-27T18:50:00Z",
      }),
    ).toEqual({ pollDraftState: false, intervalMs: 45_000 });

    // If checks supply a headSha without updatedAt and detail has an old updatedAt without a SHA,
    // never trust the unattached timestamp to back off to 120s.
    expect(
      resolvePullRequestPanelChecksPolling({
        state: "open",
        isDraft: false,
        provider: "github",
        checks: [],
        checksObservedAt: now,
        headUpdatedAt: "2026-11-27T18:50:00Z",
        checksHeadSha: shaB,
      }),
    ).toEqual({ pollDraftState: false, intervalMs: 45_000 });

    // Without checksHeadSha (older servers / non-GitHub adapters), keep the 45s fallback.
    expect(
      resolvePullRequestPanelChecksPolling({
        state: "open",
        isDraft: false,
        provider: "github",
        checks: [],
        checksObservedAt: now,
        headUpdatedAt: "2026-11-27T18:50:00Z",
        checksUpdatedAt: "2026-11-27T18:50:00Z",
      }),
    ).toEqual({ pollDraftState: false, intervalMs: 45_000 });

    expect(
      resolvePullRequestPanelChecksPolling({
        state: "open",
        isDraft: false,
        provider: "github",
        checks: [],
      }),
    ).toEqual({ pollDraftState: false, intervalMs: 45_000 });

    expect(
      resolvePullRequestPanelChecksPolling({
        state: "open",
        isDraft: true,
        provider: "github",
        checks: [],
        checksObservedAt: now,
        headUpdatedAt: "2026-11-27T18:50:00Z",
        checksHeadSha: shaA,
      }),
    ).toEqual({ pollDraftState: true, intervalMs: 60_000 });
  });
});
