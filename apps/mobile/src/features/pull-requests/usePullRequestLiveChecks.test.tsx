import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  PullRequestCheck,
  PullRequestDetail,
  PullRequestState,
} from "@t3tools/contracts/pullRequest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  connected: true,
  supported: true,
  checksData: null as {
    readonly state: PullRequestState;
    readonly checks: ReadonlyArray<PullRequestCheck>;
    readonly observedAt?: number;
    readonly headSha?: string;
    readonly updatedAt?: string;
  } | null,
  checksRefresh: vi.fn(),
  detailRefresh: vi.fn(),
  focusCleanup: undefined as (() => void) | undefined,
  stateValue: undefined as unknown,
  stateInitialized: false,
}));

vi.mock("react", async (original) => ({
  ...(await original()),
  useState: <T,>(initial: T | (() => T)) => {
    if (!mocks.stateInitialized) {
      mocks.stateValue = typeof initial === "function" ? (initial as () => T)() : initial;
      mocks.stateInitialized = true;
    }
    const setState = (next: T | ((previous: T) => T)) => {
      mocks.stateValue =
        typeof next === "function" ? (next as (previous: T) => T)(mocks.stateValue as T) : next;
    };
    return [mocks.stateValue as T, setState] as const;
  },
}));

vi.mock("@react-navigation/native", () => ({
  useFocusEffect: (effect: () => (() => void) | undefined) => {
    mocks.focusCleanup?.();
    mocks.focusCleanup = effect();
  },
}));

vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({
    environment: { capabilities: { pullRequestChecks: mocks.supported } },
  }),
}));

vi.mock("../../state/pull-requests", () => ({
  composerPullRequests: {
    checks: () => "checks-atom",
  },
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data: atom === null ? null : mocks.checksData,
    isSuccess: atom !== null && mocks.checksData !== null,
    isPending: false,
    error: null,
    refresh: mocks.checksRefresh,
  }),
}));

vi.mock("./usePullRequestConnected", () => ({
  usePullRequestConnected: () => mocks.connected,
}));

import { usePullRequestLiveChecks } from "./usePullRequestLiveChecks";

function makeDetail(input: {
  readonly number?: number;
  readonly provider?: string;
  readonly state: PullRequestState;
  readonly isDraft?: boolean;
  readonly checks?: ReadonlyArray<PullRequestCheck>;
  readonly headSha?: string;
  readonly updatedAt?: string;
  readonly observedAt?: number;
}): PullRequestDetail {
  return {
    provider: SourceControlProviderKind.make(input.provider ?? "github"),
    projectId: ProjectId.make("project"),
    projectTitle: "Project",
    workspaceRoot: "/workspace",
    repository: "owner/repo",
    number: input.number ?? 1,
    title: "PR #1",
    body: "",
    url: "https://github.com/owner/repo/pull/1",
    author: { login: "author", name: null, avatarUrl: null },
    viewer: "author",
    state: input.state,
    isDraft: input.isDraft ?? false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    headBranch: "feature",
    ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
    baseBranch: "main",
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: input.updatedAt ?? "2026-09-01T00:00:00Z",
    ...(input.observedAt === undefined ? {} : { observedAt: input.observedAt }),
    mergedAt: input.state === "merged" ? "2026-09-01T01:00:00Z" : null,
    closedAt: input.state === "closed" ? "2026-09-01T01:00:00Z" : null,
    reviewers: [],
    labels: [],
    checks: [...(input.checks ?? [])],
    mergeCapabilities: { merge: false, squash: false, rebase: false },
    capabilities: {
      diff: true,
      comment: false,
      search: true,
      actions: [],
      mergeMethods: [],
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
      edit: { changeRequest: false, comment: false },
    },
    viewerPermissions: {
      actions: [],
      comment: false,
      resolve: false,
      verdicts: [],
      requestReviewers: false,
    },
  };
}

const params = {
  environmentId: EnvironmentId.make("environment"),
  projectId: ProjectId.make("project"),
  repository: "owner/repo",
  number: 1,
};

afterEach(() => {
  mocks.focusCleanup?.();
  mocks.focusCleanup = undefined;
  mocks.stateValue = undefined;
  mocks.stateInitialized = false;
  vi.useRealTimers();
  mocks.connected = true;
  mocks.supported = true;
  mocks.checksData = null;
  mocks.checksRefresh.mockReset();
  mocks.detailRefresh.mockReset();
});

describe("usePullRequestLiveChecks", () => {
  it("polls only checks on backed-off empty GitHub PRs and resets to 45s when checks.headSha moves", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    const initialSha = "a".repeat(40);
    const pushedSha = "b".repeat(40);
    vi.setSystemTime(startMs);
    const staleDetail = makeDetail({
      state: "open",
      isDraft: false,
      checks: [],
      headSha: initialSha,
      updatedAt: "2026-09-01T00:00:00Z",
      observedAt: startMs,
    });
    mocks.checksData = {
      state: "open",
      checks: [],
      observedAt: startMs,
      headSha: initialSha,
      updatedAt: "2026-09-01T00:00:00Z",
    };
    usePullRequestLiveChecks(params, staleDetail, mocks.detailRefresh);

    vi.advanceTimersByTime(119_999);
    expect(mocks.checksRefresh).not.toHaveBeenCalled();
    expect(mocks.detailRefresh).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.checksRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.detailRefresh).not.toHaveBeenCalled();

    mocks.checksData = {
      state: "open",
      checks: [],
      observedAt: startMs + 120_000,
      headSha: pushedSha,
      updatedAt: "2026-09-01T00:11:40Z",
    };
    usePullRequestLiveChecks(params, staleDetail, mocks.detailRefresh);

    vi.advanceTimersByTime(45_000);
    expect(mocks.checksRefresh).toHaveBeenCalledTimes(2);
    expect(mocks.detailRefresh).not.toHaveBeenCalled();
  });

  it("keeps the 45s cadence on Azure DevOps when updatedAt stays at creation time", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-09-01T01:00:00Z");
    vi.setSystemTime(startMs);
    mocks.checksData = { state: "open", checks: [], observedAt: startMs };
    usePullRequestLiveChecks(
      params,
      makeDetail({
        provider: "azure-devops",
        state: "open",
        isDraft: false,
        checks: [],
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      mocks.detailRefresh,
    );

    vi.advanceTimersByTime(45_000);
    expect(mocks.checksRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.detailRefresh).not.toHaveBeenCalled();
  });

  it("falls back to 45s when checks omit headSha (older servers or non-GitHub adapters)", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    vi.setSystemTime(startMs);
    mocks.checksData = { state: "open", checks: [], observedAt: startMs };
    usePullRequestLiveChecks(
      params,
      makeDetail({
        state: "open",
        isDraft: false,
        checks: [],
        headSha: "a".repeat(40),
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      mocks.detailRefresh,
    );

    vi.advanceTimersByTime(45_000);
    expect(mocks.checksRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.detailRefresh).not.toHaveBeenCalled();
  });

  it("keeps 45s when checks supply headSha without updatedAt and detail only has an old updatedAt without a SHA", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    vi.setSystemTime(startMs);
    mocks.checksData = {
      state: "open",
      checks: [],
      observedAt: startMs,
      headSha: "b".repeat(40),
    };
    usePullRequestLiveChecks(
      params,
      makeDetail({
        state: "open",
        isDraft: false,
        checks: [],
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      mocks.detailRefresh,
    );

    vi.advanceTimersByTime(45_000);
    expect(mocks.checksRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.detailRefresh).not.toHaveBeenCalled();
  });

  it("restarts 45s polling from first observation when a new SHA is seen 110s after the push", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    const initialSha = "a".repeat(40);
    const pushedSha = "b".repeat(40);
    vi.setSystemTime(startMs);
    const staleDetail = makeDetail({
      state: "open",
      isDraft: false,
      checks: [],
      headSha: initialSha,
      updatedAt: "2026-09-01T00:00:00Z",
      observedAt: startMs,
    });
    mocks.checksData = {
      state: "open",
      checks: [],
      observedAt: startMs,
      headSha: initialSha,
      updatedAt: "2026-09-01T00:00:00Z",
    };
    usePullRequestLiveChecks(params, staleDetail, mocks.detailRefresh);

    vi.advanceTimersByTime(120_000);
    expect(mocks.checksRefresh).toHaveBeenCalledTimes(1);

    mocks.checksData = {
      state: "open",
      checks: [],
      observedAt: startMs + 120_000,
      headSha: pushedSha,
      updatedAt: "2026-09-01T00:10:10Z",
    };
    usePullRequestLiveChecks(params, staleDetail, mocks.detailRefresh);

    vi.advanceTimersByTime(45_000);
    expect(mocks.checksRefresh).toHaveBeenCalledTimes(2);
    expect(mocks.detailRefresh).not.toHaveBeenCalled();
  });

  it("stays at 45s when checks carry headSha and updatedAt without their own observedAt", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    const sha = "a".repeat(40);
    vi.setSystemTime(startMs);
    mocks.checksData = {
      state: "open",
      checks: [],
      headSha: sha,
      updatedAt: "2026-09-01T00:00:00Z",
    };
    usePullRequestLiveChecks(
      params,
      makeDetail({
        state: "open",
        isDraft: false,
        checks: [],
        headSha: sha,
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      mocks.detailRefresh,
    );

    vi.advanceTimersByTime(45_000);
    expect(mocks.checksRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.detailRefresh).not.toHaveBeenCalled();
  });

  it("polls draft state every 120s for drafts without active checks and stops when closed", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    vi.setSystemTime(startMs);
    mocks.checksData = { state: "open", checks: [], observedAt: startMs };
    usePullRequestLiveChecks(
      params,
      makeDetail({
        state: "open",
        isDraft: true,
        checks: [],
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      mocks.detailRefresh,
    );

    vi.advanceTimersByTime(120_000);
    expect(mocks.checksRefresh).not.toHaveBeenCalled();
    expect(mocks.detailRefresh).toHaveBeenCalledTimes(1);

    mocks.checksData = { state: "closed", checks: [], observedAt: startMs + 120_000 };
    mocks.detailRefresh.mockReset();
    usePullRequestLiveChecks(
      params,
      makeDetail({
        state: "closed",
        isDraft: false,
        checks: [],
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs + 120_000,
      }),
      mocks.detailRefresh,
    );

    vi.advanceTimersByTime(120_000);
    expect(mocks.checksRefresh).not.toHaveBeenCalled();
    expect(mocks.detailRefresh).not.toHaveBeenCalled();
  });
});
