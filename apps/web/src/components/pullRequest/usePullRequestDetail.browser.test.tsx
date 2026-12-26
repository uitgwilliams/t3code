import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  PullRequestCheck,
  PullRequestDetail,
  PullRequestRef,
  PullRequestState,
} from "@t3tools/contracts/pullRequest";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";

const environmentId = EnvironmentId.make("environment");

const state = vi.hoisted(() => ({
  detail: null as PullRequestDetail | null,
  checksObservedAt: 1_000 as number | undefined,
  checksHeadSha: undefined as string | undefined,
  checksUpdatedAt: undefined as string | undefined,
  detailAtomTargets: [] as Array<{ readonly input?: { readonly allowStale?: boolean } }>,
  detailRefresh: vi.fn(),
  checksRefresh: vi.fn(),
  activityRefresh: vi.fn(),
  summaryRefresh: vi.fn(),
  linkedSummaryAtom: vi.fn(),
}));

const DETAIL_QUERY = Symbol("detail");
const ACTIVITY_QUERY = Symbol("activity");
const CHECKS_QUERY = Symbol("checks");
const SUMMARY_QUERY = Symbol("summary");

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
    linkedPullRequestDetailAtom: ((target: unknown) => {
      state.linkedSummaryAtom(target);
      return SUMMARY_QUERY;
    }) as never,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      detail: ((target: { readonly input?: { readonly allowStale?: boolean } }) => {
        state.detailAtomTargets.push(target);
        return DETAIL_QUERY;
      }) as never,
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
                ...(state.checksObservedAt === undefined
                  ? {}
                  : { observedAt: state.checksObservedAt }),
                ...(state.checksHeadSha === undefined ? {} : { headSha: state.checksHeadSha }),
                ...(state.checksUpdatedAt === undefined
                  ? {}
                  : { updatedAt: state.checksUpdatedAt }),
              },
        dataUpdatedAt: 1_000,
        isPending: false,
        isSuccess: state.detail !== null,
        error: null,
        refresh: state.checksRefresh,
      };
    }
    if (query === SUMMARY_QUERY) {
      return {
        data: null,
        dataUpdatedAt: 0,
        isPending: false,
        isSuccess: false,
        error: null,
        refresh: state.summaryRefresh,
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
  readonly provider?: string;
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

function resetMocks(
  detail: PullRequestDetail,
  checks?: {
    readonly observedAt?: number | undefined;
    readonly headSha?: string | undefined;
    readonly updatedAt?: string | undefined;
  },
) {
  state.detail = detail;
  state.checksObservedAt = checks && "observedAt" in checks ? checks.observedAt : 1_000;
  state.checksHeadSha = checks?.headSha;
  state.checksUpdatedAt = checks?.updatedAt;
  state.detailAtomTargets.length = 0;
  state.detailRefresh.mockReset();
  state.checksRefresh.mockReset();
  state.activityRefresh.mockReset();
  state.summaryRefresh.mockReset();
  state.linkedSummaryAtom.mockReset();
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

  it("polls only checks on backed-off empty GitHub PRs and resets to 45s when checks.headSha moves", async () => {
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    const initialSha = "a".repeat(40);
    const pushedSha = "b".repeat(40);
    resetMocks(
      makeDetail({
        number: 7,
        state: "open",
        isDraft: false,
        checks: [],
        headSha: initialSha,
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      {
        observedAt: startMs,
        headSha: initialSha,
        updatedAt: "2026-09-01T00:00:00Z",
      },
    );
    using _timers = fakeTimers({ now: startMs });
    await using screen = await render(<Probe reference={makeReference(7)} />, { router: false });

    expect(state.linkedSummaryAtom).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTime(119_999));
    expect(state.checksRefresh).not.toHaveBeenCalled();
    expect(state.detailRefresh).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTime(1));
    expect(state.checksRefresh).toHaveBeenCalledTimes(1);
    expect(state.detailRefresh).not.toHaveBeenCalled();
    expect(state.summaryRefresh).not.toHaveBeenCalled();

    state.checksObservedAt = startMs + 120_000;
    state.checksHeadSha = pushedSha;
    state.checksUpdatedAt = "2026-09-01T00:11:40Z";
    await screen.rerender(<Probe reference={makeReference(7)} />);

    await act(() => vi.advanceTimersByTime(45_000));
    expect(state.checksRefresh).toHaveBeenCalledTimes(2);
    expect(state.detailRefresh).not.toHaveBeenCalled();
  });

  it("falls back to 45s when checks omit headSha (older servers or non-GitHub adapters)", async () => {
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    resetMocks(
      makeDetail({
        number: 11,
        state: "open",
        isDraft: false,
        checks: [],
        headSha: "a".repeat(40),
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      { observedAt: startMs },
    );
    using _timers = fakeTimers({ now: startMs });
    await using _screen = await render(<Probe reference={makeReference(11)} />, { router: false });

    await act(() => vi.advanceTimersByTime(45_000));
    expect(state.checksRefresh).toHaveBeenCalledTimes(1);
    expect(state.detailRefresh).not.toHaveBeenCalled();
  });

  it("keeps 45s when checks supply headSha without updatedAt and detail only has an old updatedAt without a SHA", async () => {
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    resetMocks(
      makeDetail({
        number: 12,
        state: "open",
        isDraft: false,
        checks: [],
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      { observedAt: startMs, headSha: "b".repeat(40) },
    );
    using _timers = fakeTimers({ now: startMs });
    await using _screen = await render(<Probe reference={makeReference(12)} />, { router: false });

    await act(() => vi.advanceTimersByTime(45_000));
    expect(state.checksRefresh).toHaveBeenCalledTimes(1);
    expect(state.detailRefresh).not.toHaveBeenCalled();
  });

  it("restarts 45s polling from first observation when a new SHA is seen 110s after the push", async () => {
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    const initialSha = "a".repeat(40);
    const pushedSha = "b".repeat(40);
    resetMocks(
      makeDetail({
        number: 13,
        state: "open",
        isDraft: false,
        checks: [],
        headSha: initialSha,
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      { observedAt: startMs, headSha: initialSha, updatedAt: "2026-09-01T00:00:00Z" },
    );
    using _timers = fakeTimers({ now: startMs });
    await using screen = await render(<Probe reference={makeReference(13)} />, { router: false });

    await act(() => vi.advanceTimersByTime(120_000));
    expect(state.checksRefresh).toHaveBeenCalledTimes(1);

    // Push happened 110s ago (00:10:10Z), first observed on this 00:12:00Z checks response.
    state.checksObservedAt = startMs + 120_000;
    state.checksHeadSha = pushedSha;
    state.checksUpdatedAt = "2026-09-01T00:10:10Z";
    await screen.rerender(<Probe reference={makeReference(13)} />);

    await act(() => vi.advanceTimersByTime(45_000));
    expect(state.checksRefresh).toHaveBeenCalledTimes(2);
    expect(state.detailRefresh).not.toHaveBeenCalled();
  });

  it("stays at 45s when checks carry headSha and updatedAt without their own observedAt", async () => {
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    const sha = "a".repeat(40);
    resetMocks(
      makeDetail({
        number: 14,
        state: "open",
        isDraft: false,
        checks: [],
        headSha: sha,
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      { observedAt: undefined, headSha: sha, updatedAt: "2026-09-01T00:00:00Z" },
    );
    using _timers = fakeTimers({ now: startMs });
    await using _screen = await render(<Probe reference={makeReference(14)} />, { router: false });

    await act(() => vi.advanceTimersByTime(45_000));
    expect(state.checksRefresh).toHaveBeenCalledTimes(1);
    expect(state.detailRefresh).not.toHaveBeenCalled();
  });

  it("does not mount the 60s summary atom and pauses the single panel timer while hidden", async () => {
    const startMs = Date.parse("2026-09-01T00:10:00Z");
    const sha = "a".repeat(40);
    resetMocks(
      makeDetail({
        number: 8,
        state: "open",
        isDraft: false,
        checks: [],
        headSha: sha,
        updatedAt: "2026-09-01T00:00:00Z",
        observedAt: startMs,
      }),
      { observedAt: startMs, headSha: sha, updatedAt: "2026-09-01T00:00:00Z" },
    );
    using _timers = fakeTimers({ now: startMs });
    let visibility: DocumentVisibilityState = "visible";
    const originalDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    try {
      await using _screen = await render(<Probe reference={makeReference(8)} />, { router: false });
      expect(state.linkedSummaryAtom).not.toHaveBeenCalled();

      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      await act(() => vi.advanceTimersByTime(240_000));
      expect(state.detailRefresh).not.toHaveBeenCalled();
      expect(state.checksRefresh).not.toHaveBeenCalled();
      expect(state.summaryRefresh).not.toHaveBeenCalled();
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(document, "visibilityState", originalDescriptor);
      } else {
        delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
      }
    }
  });

  it("keeps the 45s cadence for Azure DevOps and TanStack Source PRs whose updatedAt stays at creation time", async () => {
    const startMs = Date.parse("2026-09-01T01:00:00Z");
    using _timers = fakeTimers({ now: startMs });

    for (const [index, provider] of (["azure-devops", "tanstack-source"] as const).entries()) {
      const prNumber = 9 + index;
      resetMocks(
        makeDetail({
          number: prNumber,
          provider,
          state: "open",
          isDraft: false,
          checks: [],
          updatedAt: "2026-09-01T00:00:00Z",
          observedAt: startMs,
        }),
        { observedAt: startMs },
      );
      await using _screen = await render(<Probe reference={makeReference(prNumber)} />, {
        router: false,
      });
      await act(() => vi.advanceTimersByTime(45_000));
      expect(state.checksRefresh).toHaveBeenCalledTimes(1);
      expect(state.detailRefresh).not.toHaveBeenCalled();
    }
  });
});
