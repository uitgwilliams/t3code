import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestCheck,
  type PullRequestDetail,
  type PullRequestRef,
  type PullRequestState,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";

const environmentId = EnvironmentId.make("environment");

const state = vi.hoisted(() => ({
  detail: null as PullRequestDetail | null,
  detailRefresh: vi.fn(),
  checksRefresh: vi.fn(),
  activityRefresh: vi.fn(),
}));

const DETAIL_QUERY = Symbol("detail");
const ACTIVITY_QUERY = Symbol("activity");
const CHECKS_QUERY = Symbol("checks");

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => []) as never,
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      [
        environmentId,
        {
          environment: {
            capabilities: { pullRequestChecks: true },
          },
        },
      ],
    ])) as never,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      detail: (() => DETAIL_QUERY) as never,
      activity: (() => ACTIVITY_QUERY) as never,
      checks: (() => CHECKS_QUERY) as never,
    },
    useSharedPullRequestSummary: () => null,
  };
});

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => {
    if (query === DETAIL_QUERY) {
      return {
        data: state.detail,
        dataUpdatedAt: 1_000,
        isPending: false,
        isSuccess: state.detail !== null,
        error: null,
        refresh: state.detailRefresh,
      };
    }
    if (query === CHECKS_QUERY) {
      return {
        data:
          state.detail === null
            ? null
            : {
                state: state.detail.state,
                checks: state.detail.checks,
                observedAt: 1_000,
              },
        dataUpdatedAt: 1_000,
        isPending: false,
        isSuccess: state.detail !== null,
        error: null,
        refresh: state.checksRefresh,
      };
    }
    return {
      data: null,
      dataUpdatedAt: 0,
      isPending: false,
      isSuccess: false,
      error: null,
      refresh: state.activityRefresh,
    };
  }) as never,
}));

import { usePullRequestDetail } from "./usePullRequestDetail";

function makeDetail(input: {
  readonly number: number;
  readonly state: PullRequestState;
  readonly isDraft?: boolean;
  readonly checks?: ReadonlyArray<PullRequestCheck>;
}): PullRequestDetail {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: ProjectId.make("project"),
    projectTitle: "Project",
    workspaceRoot: "/workspace",
    repository: "owner/repo",
    number: input.number,
    title: `PR #${input.number}`,
    body: "",
    url: `https://github.com/owner/repo/pull/${input.number}`,
    author: { login: "author", name: null, avatarUrl: null },
    viewer: "author",
    state: input.state,
    isDraft: input.isDraft ?? false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    headBranch: `branch-${input.number}`,
    baseBranch: "main",
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-01T00:00:00Z",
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

function makeReference(number: number): PullRequestRef {
  return {
    projectId: ProjectId.make("project"),
    repository: "owner/repo",
    number,
  };
}

function Probe(props: { readonly reference: PullRequestRef }) {
  usePullRequestDetail(environmentId, props.reference, null);
  return null;
}

function resetMocks(detail: PullRequestDetail) {
  state.detail = detail;
  state.detailRefresh.mockReset();
  state.checksRefresh.mockReset();
  state.activityRefresh.mockReset();
}

describe("usePullRequestDetail checks refresh", () => {
  it("polls an open non-draft PR with zero checks every 45s", async () => {
    resetMocks(makeDetail({ number: 1, state: "open", isDraft: false, checks: [] }));
    using _timers = fakeTimers({ now: 1_000_000 });
    await using _screen = await render(<Probe reference={makeReference(1)} />, { router: false });

    await act(() => vi.advanceTimersByTime(44_999));
    expect(state.checksRefresh).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTime(1));
    expect(state.checksRefresh).toHaveBeenCalledTimes(1);
    expect(state.detailRefresh).not.toHaveBeenCalled();
  });

  it("stops checks polling and polls draft state every 120s for open drafts without active checks", async () => {
    resetMocks(makeDetail({ number: 2, state: "open", isDraft: true, checks: [] }));
    using _timers = fakeTimers({ now: 1_000_000 });
    await using _screen = await render(<Probe reference={makeReference(2)} />, { router: false });

    await act(() => vi.advanceTimersByTime(45_000));
    expect(state.checksRefresh).not.toHaveBeenCalled();
    expect(state.detailRefresh).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTime(75_000));
    expect(state.checksRefresh).not.toHaveBeenCalled();
    expect(state.detailRefresh).toHaveBeenCalledTimes(1);
  });

  it("polls checks every 45s for an open draft with active checks", async () => {
    resetMocks(
      makeDetail({
        number: 3,
        state: "open",
        isDraft: true,
        checks: [{ name: "CI", status: "pending", description: null, url: null }],
      }),
    );
    using _timers = fakeTimers({ now: 1_000_000 });
    await using _screen = await render(<Probe reference={makeReference(3)} />, { router: false });

    await act(() => vi.advanceTimersByTime(45_000));
    expect(state.checksRefresh).toHaveBeenCalledTimes(1);
    expect(state.detailRefresh).not.toHaveBeenCalled();
  });

  it("does not poll checks or draft state for closed or merged PRs", async () => {
    using _timers = fakeTimers({ now: 1_000_000 });

    resetMocks(makeDetail({ number: 4, state: "closed", isDraft: false, checks: [] }));
    {
      await using _screen = await render(<Probe reference={makeReference(4)} />, { router: false });
      await act(() => vi.advanceTimersByTime(120_000));
      expect(state.checksRefresh).not.toHaveBeenCalled();
      expect(state.detailRefresh).not.toHaveBeenCalled();
    }

    resetMocks(makeDetail({ number: 5, state: "merged", isDraft: false, checks: [] }));
    {
      await using _screen = await render(<Probe reference={makeReference(5)} />, { router: false });
      await act(() => vi.advanceTimersByTime(120_000));
      expect(state.checksRefresh).not.toHaveBeenCalled();
      expect(state.detailRefresh).not.toHaveBeenCalled();
    }
  });

  it("keeps the 60s cadence for open non-draft PRs with settled checks", async () => {
    resetMocks(
      makeDetail({
        number: 6,
        state: "open",
        isDraft: false,
        checks: [{ name: "CI", status: "success", description: null, url: null }],
      }),
    );
    using _timers = fakeTimers({ now: 1_000_000 });
    await using _screen = await render(<Probe reference={makeReference(6)} />, { router: false });

    await act(() => vi.advanceTimersByTime(45_000));
    expect(state.checksRefresh).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTime(15_000));
    expect(state.checksRefresh).toHaveBeenCalledTimes(1);
  });
});
