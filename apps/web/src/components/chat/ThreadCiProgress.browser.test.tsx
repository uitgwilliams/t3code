import {
  EnvironmentId,
  ProjectId,
  type PullRequestCheck,
  type PullRequestChecks,
  type PullRequestRepoWorkflowRuns,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

const DEFAULT_OBSERVED_AT = Date.parse("2026-11-27T19:00:00Z");

const { queryResult } = vi.hoisted(() => ({
  queryResult: {
    settledNull: false,
    withQueuedJob: false,
    observedAt: Date.parse("2026-11-27T19:00:00Z"),
    headSha: "sha-1" as string | undefined,
    customChecks: null as ReadonlyArray<PullRequestCheck> | null,
    additionalChecks: new Map<number, ReadonlyArray<PullRequestCheck>>(),
    repoQueue: null as PullRequestRepoWorkflowRuns | null,
  },
}));

function resetQueryResult() {
  queryResult.settledNull = false;
  queryResult.withQueuedJob = false;
  queryResult.observedAt = DEFAULT_OBSERVED_AT;
  queryResult.headSha = "sha-1";
  queryResult.customChecks = null;
  queryResult.additionalChecks.clear();
  queryResult.repoQueue = null;
}

function checksFor(number: number): PullRequestChecks {
  return {
    state: "open",
    observedAt: queryResult.observedAt,
    ...(queryResult.headSha === undefined ? {} : { headSha: queryResult.headSha }),
    checks: queryResult.additionalChecks.get(number) ??
      queryResult.customChecks ?? [
        {
          name: "Integration tests",
          status: "pending",
          description: null,
          url: "https://github.com/owner/repo/actions/runs/42/job/43",
          startedAt: "2026-11-27T18:54:00Z",
          estimatedDurationMs: 600_000,
        },
        ...(queryResult.withQueuedJob
          ? [
              {
                name: "Build",
                status: "pending" as const,
                queued: true,
                description: null,
                url: "https://github.com/owner/repo/actions/runs/42/job/44",
                estimatedDurationMs: 600_000,
              },
            ]
          : []),
        {
          name: "Test Web ${{ matrix.shard }}",
          status: "skipped",
          description: null,
          url: null,
        },
        {
          name: "Test Web (${{ matrix.browser }})",
          status: "skipped",
          description: null,
          url: null,
        },
      ],
  };
}

vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useThreadCiObservations: (environmentId, projectId, links) =>
      queryResult.settledNull
        ? []
        : links.map((link) => {
            const reference = {
              projectId,
              host: link.host,
              repository: link.repository,
              number: link.number,
            };
            return {
              atom: actual.pullRequestEnvironment.checks({ environmentId, input: reference }),
              link,
              reference,
              result: checksFor(link.number),
              summary: null,
            };
          }),
  };
});

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuerySelector: ((_atom: unknown, select: (value: unknown) => unknown) =>
    select(AsyncResult.success(queryResult.repoQueue))) as never,
  useEnvironmentQueryRefresh: () => ({ refresh: vi.fn(), isPending: () => false }),
}));

import { act, fakeTimers, render } from "../../../test/render";
import { ThreadCiProgress } from "./ThreadCiProgress";
import { CI_PROGRESS_TICK_INTERVAL_MS } from "./threadCiProgress.logic";

const link = (
  number: number,
  linkedAt: string,
  snapshot: ThreadPullRequestLink["snapshot"] = null,
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "Owner/Repo",
  number,
  url: "https://github.com/owner/repo/pull/" + number,
  linkedAt,
  source: "manual",
  snapshot,
  stack: null,
});

const strip = (
  snapshot: ThreadPullRequestLink["snapshot"] = null,
  linkedAt = "2026-11-27T18:50:00Z",
  extraLinks: ReadonlyArray<ThreadPullRequestLink> = [],
) => (
  <ThreadCiProgress
    environmentId={EnvironmentId.make("environment")}
    projectId={ProjectId.make("project")}
    links={[link(7, linkedAt, snapshot), ...extraLinks]}
  />
);

it("opens the repo queue and keeps unlinked actions as links", async () => {
  resetQueryResult();
  queryResult.additionalChecks.set(8, [
    { name: "Check", status: "pending", queued: true, description: null, url: null },
  ]);
  queryResult.additionalChecks.set(9, [
    { name: "Build", status: "failure", description: null, url: null },
  ]);
  const run = (id: number, number: number | null, status: "running" | "queued") => ({
    id,
    status,
    name: "Check",
    title: "Run checks",
    branch: "main",
    event: number === null ? "push" : "pull_request",
    headSha: "7c1e9a2",
    queuedAt: DEFAULT_OBSERVED_AT - (50 - id) * 60_000,
    startedAt: status === "running" ? DEFAULT_OBSERVED_AT - 360_000 : null,
    pullRequestNumbers: number === null ? [] : [number],
  });
  queryResult.repoQueue = {
    observedAt: DEFAULT_OBSERVED_AT,
    runs: [run(42, 7, "running"), run(44, null, "queued"), run(45, 8, "queued")],
  };
  const links = [link(8, "2026-11-27T18:55:00Z"), link(9, "2026-11-27T18:45:00Z")];
  await using screen = await render(strip(null, undefined, links));
  await expect.element(screen.getByText("#7")).toBeVisible();
  await expect.element(screen.getByText("#9 failed")).toBeVisible();
  await userEvent.click(screen.getByText("CI running"));
  await expect.element(screen.getByText("CI queue · owner/repo")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: /main/ }))
    .toHaveAttribute("href", "https://github.com/owner/repo/actions/runs/44");
  await expect.element(screen.getByText("Finished · this thread")).toBeVisible();
  await userEvent.click(screen.getByText("this thread").first());
  await expect.element(screen.getByRole("link", { name: "Integration tests" })).toBeVisible();

  const passing = [
    {
      name: "Check",
      status: "success",
      description: null,
      url: "https://github.com/owner/repo/actions/runs/39/job/39",
    },
  ] as const;
  queryResult.additionalChecks.set(7, passing);
  queryResult.repoQueue = {
    observedAt: DEFAULT_OBSERVED_AT,
    runs: [run(43, null, "running"), run(44, 6, "queued"), run(45, 8, "queued")],
  };
  await screen.rerender(strip(null, undefined, links));
  await expect.element(screen.getByText(/2nd in line/)).toBeVisible();

  queryResult.additionalChecks.set(8, passing);
  queryResult.additionalChecks.set(9, passing);
  queryResult.repoQueue = { runs: [], observedAt: DEFAULT_OBSERVED_AT };
  await screen.rerender(strip(null, undefined, links));
  await expect.element(screen.getByText("3 PRs")).toBeVisible();
  await expect.element(screen.getByText("repo queue empty")).toBeVisible();
  await expect.element(screen.getByText("Linked PRs · Owner/Repo")).not.toBeInTheDocument();
  resetQueryResult();
});

it("opens the linked CI job with the keyboard", async () => {
  queryResult.settledNull = false;
  queryResult.customChecks = null;
  await using _screen = await render(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "60");
  await expect.element(page.getByText("~4 min left")).toBeVisible();
  await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("link", { name: "Integration tests" }))
    .toHaveAttribute("href", "https://github.com/owner/repo/actions/runs/42/job/43");
});

it("shows work-weighted progress while a job waits for a runner", async () => {
  queryResult.settledNull = false;
  queryResult.customChecks = null;
  queryResult.withQueuedJob = true;
  await using _screen = await render(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "30");
  await expect.element(page.getByText("1 job queued")).toBeVisible();
  queryResult.withQueuedJob = false;
});

it("hides the strip when the provider returns a settled null checks response", async () => {
  queryResult.settledNull = true;
  queryResult.customChecks = null;
  await using _screen = await render(strip());
  await expect.element(page.getByText("Waiting for checks")).not.toBeInTheDocument();
  await expect.element(page.getByText("#7")).not.toBeInTheDocument();
});

it("keeps skipped matrix jobs with the same display name as separate rows", async () => {
  queryResult.settledNull = false;
  queryResult.customChecks = null;
  await using _screen = await render(strip());
  await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Test Web", { exact: false }).first()).toBeVisible();
  await expect.element(page.getByText("Test Web", { exact: false })).toHaveLength(2);
  await expect.element(page.getByText("matrix.", { exact: false })).not.toBeInTheDocument();
});

it("shows skipped, draft, and no-run states without a progress bar or endless wait", async () => {
  queryResult.settledNull = false;
  queryResult.withQueuedJob = false;
  queryResult.customChecks = [
    { name: "Check", status: "skipped", description: null, url: null },
    { name: "Test Server", status: "skipped", description: null, url: null },
  ];
  await using screen = await render(strip());
  await expect.element(page.getByText("Checks skipped")).toBeVisible();
  await expect.element(page.getByRole("progressbar")).not.toBeInTheDocument();

  await screen.rerender(
    strip({
      state: "open",
      title: "Draft PR",
      headBranch: "g3/draft",
      baseBranch: "main",
      isDraft: true,
      updatedAt: "2026-11-27T19:00:00Z",
      syncedAt: "2026-11-27T19:00:00Z",
    }),
  );
  await expect.element(page.getByText("Draft: CI runs when ready")).toBeVisible();
  await expect.element(page.getByRole("progressbar")).not.toBeInTheDocument();

  queryResult.customChecks = [];
  await screen.rerender(strip(null, "2026-11-27T18:59:30Z"));
  await expect.element(page.getByText("Waiting for checks").first()).toBeVisible();
  await expect.element(page.getByRole("progressbar")).not.toBeInTheDocument();

  await screen.rerender(strip(null, "2026-11-27T18:50:00Z"));
  await expect.element(page.getByText("No checks reported").first()).toBeVisible();
  await expect.element(page.getByText("Waiting for checks")).not.toBeInTheDocument();
  await expect.element(page.getByRole("progressbar")).not.toBeInTheDocument();
  resetQueryResult();
});

it("resets displayed progress when a same-SHA rerun starts", async () => {
  resetQueryResult();
  queryResult.observedAt = Date.parse("2026-11-27T19:06:00Z");
  queryResult.customChecks = [
    {
      name: "Integration tests",
      status: "pending",
      description: null,
      url: "https://github.com/owner/repo/actions/runs/42/job/43",
      startedAt: "2026-11-27T18:54:00Z",
      estimatedDurationMs: 600_000,
    },
  ];
  await using screen = await render(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "99");

  // Previous pass completes, then a rerun starts on the exact same head SHA.
  queryResult.observedAt = Date.parse("2026-11-27T19:06:30Z");
  queryResult.customChecks = [
    {
      name: "Integration tests",
      status: "success",
      description: null,
      url: "https://github.com/owner/repo/actions/runs/42/job/43",
      estimatedDurationMs: 600_000,
    },
  ];
  await screen.rerender(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "100");

  queryResult.observedAt = Date.parse("2026-11-27T19:07:12Z");
  queryResult.customChecks = [
    {
      name: "Integration tests",
      status: "pending",
      description: null,
      url: "https://github.com/owner/repo/actions/runs/42/job/99",
      runAttempt: 2,
      startedAt: "2026-11-27T19:07:00Z",
      estimatedDurationMs: 600_000,
    },
  ];
  await screen.rerender(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "2");

  // A direct active-to-active rerun on the same SHA (missed completed poll) also resets.
  queryResult.observedAt = Date.parse("2026-11-27T19:19:00Z");
  await screen.rerender(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "99");

  queryResult.observedAt = Date.parse("2026-11-27T19:20:12Z");
  queryResult.customChecks = [
    {
      name: "Integration tests",
      status: "pending",
      description: null,
      url: "https://github.com/owner/repo/actions/runs/42/job/105",
      runAttempt: 3,
      startedAt: "2026-11-27T19:20:00Z",
      estimatedDurationMs: 600_000,
    },
  ];
  await screen.rerender(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "2");
});

it("keeps the progress bar and floor across a transient poll with no duration estimates", async () => {
  resetQueryResult();
  queryResult.observedAt = Date.parse("2026-11-27T19:00:00Z");
  queryResult.customChecks = [
    {
      name: "Integration tests",
      status: "pending",
      description: null,
      url: "https://github.com/owner/repo/actions/runs/42/job/43",
      startedAt: "2026-11-27T18:57:00Z",
      estimatedDurationMs: 600_000,
    },
  ];
  await using screen = await render(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "30");

  // Transient poll drops duration estimates while the same run is still pending.
  queryResult.observedAt = Date.parse("2026-11-27T19:00:45Z");
  queryResult.customChecks = [
    {
      name: "Integration tests",
      status: "pending",
      description: null,
      url: "https://github.com/owner/repo/actions/runs/42/job/43",
      startedAt: "2026-11-27T18:57:00Z",
    },
  ];
  await screen.rerender(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "30");

  // Estimates return at a lower raw value (25%) for the same run; floor holds at 30%.
  queryResult.observedAt = Date.parse("2026-11-27T19:01:30Z");
  queryResult.customChecks = [
    {
      name: "Integration tests",
      status: "pending",
      description: null,
      url: "https://github.com/owner/repo/actions/runs/42/job/43",
      startedAt: "2026-11-27T18:56:30Z",
      estimatedDurationMs: 600_000,
    },
    {
      name: "Build",
      status: "pending",
      queued: true,
      description: null,
      url: "https://github.com/owner/repo/actions/runs/42/job/44",
      estimatedDurationMs: 600_000,
    },
  ];
  await screen.rerender(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "30");

  // A new workflow run without estimates clears the stale floor instead of carrying 30% forward.
  queryResult.observedAt = Date.parse("2026-11-27T19:02:15Z");
  queryResult.customChecks = [
    {
      name: "CI",
      status: "pending",
      queued: true,
      description: null,
      url: "https://github.com/owner/repo/actions/runs/43",
    },
  ];
  await screen.rerender(strip());
  await expect.element(page.getByRole("progressbar")).not.toBeInTheDocument();
});

it("does not start the progress ticker when a pending job has no duration history", async () => {
  resetQueryResult();
  queryResult.customChecks = [
    {
      name: "External CI",
      status: "pending",
      description: null,
      url: null,
      startedAt: "2026-11-27T18:54:00Z",
    },
  ];
  using _timers = fakeTimers({ now: DEFAULT_OBSERVED_AT });
  using setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
  await using _screen = await render(strip());
  await expect.element(page.getByText("Estimating…")).toBeVisible();
  await expect.element(page.getByRole("progressbar")).not.toBeInTheDocument();
  expect(
    setTimeoutSpy.mock.calls.filter(([, delay]) => delay === CI_PROGRESS_TICK_INTERVAL_MS),
  ).toHaveLength(0);
});

it("advances progress from the ticker, pauses while hidden, and cleans up on unmount", async () => {
  resetQueryResult();
  let visibility: DocumentVisibilityState = "visible";
  using _visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockImplementation(() => visibility);
  using _timers = fakeTimers({ now: DEFAULT_OBSERVED_AT });
  using setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
  using clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
  using addVisibilitySpy = vi.spyOn(document, "addEventListener");
  using removeVisibilitySpy = vi.spyOn(document, "removeEventListener");
  const tickTimers = () =>
    setTimeoutSpy.mock.calls.flatMap(([, delay], index) =>
      delay === CI_PROGRESS_TICK_INTERVAL_MS ? [setTimeoutSpy.mock.results[index]?.value] : [],
    );
  const visibilityListenerDelta = () =>
    addVisibilitySpy.mock.calls.filter(([type]) => type === "visibilitychange").length -
    removeVisibilitySpy.mock.calls.filter(([type]) => type === "visibilitychange").length;

  await using screen = await render(strip());
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "60");
  await expect.element(page.getByText("~4 min left")).toBeVisible();
  expect(tickTimers().length).toBeGreaterThan(0);

  // Fails if the ticker subscription is removed.
  await act(() => vi.advanceTimersByTime(65_000));
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "70");
  await expect.element(page.getByText("~3 min left")).toBeVisible();

  // Pauses while hidden and resumes immediately when visible again.
  visibility = "hidden";
  await act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const ticksBeforeHidden = tickTimers().length;
  await act(() => vi.advanceTimersByTime(30_000));
  expect(tickTimers().length).toBe(ticksBeforeHidden);
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "70");

  visibility = "visible";
  await act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "75");
  await act(() => vi.advanceTimersByTime(10_000));
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "77");

  // Fails if ticker cleanup (timer or visibility listener removal) is removed.
  const activeTickTimer = tickTimers().at(-1);
  await screen.unmount();
  expect(clearTimeoutSpy).toHaveBeenCalledWith(activeTickTimer);
  expect(visibilityListenerDelta()).toBe(0);
  const ticksAfterUnmount = tickTimers().length;
  vi.advanceTimersByTime(15_000);
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  expect(tickTimers().length).toBe(ticksAfterUnmount);
});
