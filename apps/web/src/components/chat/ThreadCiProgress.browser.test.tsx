import {
  EnvironmentId,
  ProjectId,
  type PullRequestCheck,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

const { queryResult } = vi.hoisted(() => ({
  queryResult: {
    settledNull: false,
    withQueuedJob: false,
    customChecks: null as ReadonlyArray<PullRequestCheck> | null,
  },
}));

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuerySelector: ((_atom: unknown, select: (value: unknown) => unknown) =>
    select(
      queryResult.settledNull
        ? AsyncResult.success(null)
        : AsyncResult.success({
            state: "open",
            observedAt: Date.parse("2026-11-27T19:00:00Z"),
            checks: queryResult.customChecks ?? [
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
                      status: "pending",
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
          }),
    )) as never,
  useEnvironmentQueryRefresh: () => ({ refresh: vi.fn(), isPending: () => false }),
}));

import { render } from "../../../test/render";
import { ThreadCiProgress } from "./ThreadCiProgress";

const strip = (
  snapshot: ThreadPullRequestLink["snapshot"] = null,
  linkedAt = "2026-11-27T18:50:00Z",
) => (
  <ThreadCiProgress
    environmentId={EnvironmentId.make("environment")}
    projectId={ProjectId.make("project")}
    links={[
      {
        host: "github.com",
        repository: "owner/repo",
        number: 7,
        url: "https://github.com/owner/repo/pull/7",
        linkedAt,
        source: "manual",
        snapshot,
        stack: null,
      },
    ]}
  />
);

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
  queryResult.customChecks = null;
});
