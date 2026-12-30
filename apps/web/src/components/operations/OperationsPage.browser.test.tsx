import { RegistryContext } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OPERATIONS_FEED_SCHEMA, type OperationsFeed } from "@t3tools/contracts/operations/feed";
import type { OperationsSummary } from "@t3tools/contracts/operations/m1";
import type { OperationsFeedState } from "@t3tools/client-runtime/operations-dashboard/feed";
import type { OperationsQueryState } from "@t3tools/client-runtime/operations-dashboard/state";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { VisibleOperationsFeed, VisibleOperationsQuery } from "./OperationsPage";

const data: OperationsSummary = {
  revision: 1,
  sources: [
    {
      sourceId: "t3_projections",
      state: "live",
      availability: "available",
      coverage: "covered",
      lastSuccessAt: "2026-12-20T19:00:00Z",
      lastAttemptAt: "2026-12-20T19:01:00Z",
      consecutiveFailures: 0,
    },
  ],
  truncated: false,
  projects: [],
  rollup: {
    projectCount: 0,
    progress: null,
    linkedOpenPrCount: null,
    linkedPrChecksSummary: null,
    openDecisionCount: 9,
    deliveryIssueCount: null,
  },
  fieldCoverage: {
    projects: "covered",
    leadThreadId: "not_covered",
    rolesAndMembers: "not_covered",
    repos: "not_covered",
    leadHealth: "not_covered",
    progress: "unavailable",
    linkedPrs: "unavailable",
    decisions: "covered",
    ci: "not_covered",
  },
};
const lastSuccessAt = Date.parse("2026-12-20T19:00:00Z");

function setup() {
  const query = Atom.make<OperationsQueryState<OperationsSummary>>({
    status: "ready",
    data,
    lastSuccessAt,
    error: null,
  });
  const mounted = vi.fn();
  const unmounted = vi.fn();
  const atom = Atom.make((get) => {
    mounted();
    get.addFinalizer(unmounted);
    return get(query);
  }).pipe(Atom.setIdleTTL(0));
  const registry = AtomRegistry.make({ defaultIdleTTL: 0 });
  const ui = (
    <RegistryContext.Provider value={registry}>
      <VisibleOperationsQuery atom={atom} environmentId={EnvironmentId.make("ops-fixture")} />
    </RegistryContext.Provider>
  );
  return { query, registry, mounted, unmounted, ui };
}

it("releases the summary on hide and mounts it again on show", async () => {
  const { registry, mounted, unmounted, ui } = setup();
  using _dispose = { [Symbol.dispose]: () => registry.dispose() };
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await using screen = await render(ui, { router: "/operations" });
  await expect.element(screen.getByRole("heading", { name: "Overview" })).toBeVisible();
  await act(() => {
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await vi.waitFor(() => expect(unmounted).toHaveBeenCalledOnce());
  await expect.element(screen.getByRole("heading", { name: "Overview" })).not.toBeInTheDocument();
  await act(() => {
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.element(screen.getByRole("heading", { name: "Overview" })).toBeVisible();
  expect(mounted).toHaveBeenCalledTimes(2);
});

it("returns keyboard focus from the freshness dialog to its trigger", async () => {
  const { registry, ui } = setup();
  using _dispose = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(ui, { router: "/operations" });
  const trigger = screen.getByRole("button", { name: /Live 1\/1/ });
  await trigger.click();
  await expect.element(page.getByRole("dialog", { name: "Source freshness" })).toBeVisible();
  await expect.element(page.getByText(/Last success:.*14:00 EST/)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();
});

it("keeps the last good overview and timestamps it on disconnect", async () => {
  const { query, registry, ui } = setup();
  using _dispose = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(ui, { router: "/operations" });
  await expect.element(screen.getByRole("heading", { name: "Overview" })).toBeVisible();
  await act(() =>
    registry.set(query, { status: "disconnected", data, lastSuccessAt, error: null }),
  );
  const notice = screen.getByRole("status").filter({ hasText: "disconnected" });
  await expect.element(notice).toBeVisible();
  expect(notice.element().textContent?.replaceAll(/\p{Cf}/gu, "")).toContain(
    "2026-12-20 14:00 EST",
  );
  await expect.element(screen.getByText("Open decisions")).toBeVisible();
  await expect.element(screen.getByText("9", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
});

const sampleFeed: OperationsFeed = {
  schema: OPERATIONS_FEED_SCHEMA,
  complete: true,
  contentHash: "sample-hash",
  sections: {
    "Needs you": [
      {
        id: "sample-needs-1",
        project: "Sample project",
        kind: "decision",
        summary: "Sample checker",
        link: null,
        openedAt: null,
        ageSeconds: null,
      },
    ],
    Blocked: [],
    Running: [],
    Finished: [],
  },
  sectionComplete: {
    "Needs you": true,
    Running: true,
    Blocked: true,
    Finished: true,
  },
  sectionUnavailable: {
    "Needs you": [],
    Running: [],
    Blocked: [],
    Finished: [],
  },
};

function feedState(overrides: Partial<OperationsFeedState> = {}): OperationsFeedState {
  return {
    status: "ready",
    feed: sampleFeed,
    checkedAt: "2026-03-04T16:12:00Z",
    failure: null,
    ...overrides,
  };
}

function setupFeed(initial: OperationsFeedState = feedState()) {
  const state = Atom.make<OperationsFeedState>(initial);
  const mounted = vi.fn();
  const unmounted = vi.fn();
  const atom = Atom.make((get) => {
    mounted();
    get.addFinalizer(unmounted);
    return get(state);
  }).pipe(Atom.setIdleTTL(0));
  const registry = AtomRegistry.make({ defaultIdleTTL: 0 });
  const ui = (
    <RegistryContext.Provider value={registry}>
      <VisibleOperationsFeed
        atom={atom}
        environmentId={EnvironmentId.make("sample-environment")}
        label="Sample environment"
      />
    </RegistryContext.Provider>
  );
  return { state, registry, mounted, unmounted, ui };
}

it("shows the feed sections, row, and Roles link without a Refresh button", async () => {
  const { registry, ui } = setupFeed();
  using _dispose = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(ui, { router: "/operations" });

  for (const heading of ["Needs you", "Waiting", "Running", "Finished today"]) {
    await expect.element(screen.getByRole("heading", { level: 2, name: heading })).toBeVisible();
  }
  await expect.element(screen.getByText("Sample checker")).toBeVisible();
  await expect.element(screen.getByText("Sample project")).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Roles" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
});

it("releases the feed on hide and mounts it again on show", async () => {
  const { registry, mounted, unmounted, ui } = setupFeed();
  using _dispose = { [Symbol.dispose]: () => registry.dispose() };
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await using screen = await render(ui, { router: "/operations" });
  await expect.element(screen.getByRole("heading", { level: 2, name: "Needs you" })).toBeVisible();
  await act(() => {
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await vi.waitFor(() => expect(unmounted).toHaveBeenCalledOnce());
  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Needs you" }))
    .not.toBeInTheDocument();
  await act(() => {
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.element(screen.getByRole("heading", { level: 2, name: "Needs you" })).toBeVisible();
  expect(mounted).toHaveBeenCalledTimes(2);
});

it.each([
  ["not_available", "This server cannot provide the list yet."],
  ["unsupported_format", "This server sent the list in a format this version cannot read."],
  ["read_failed", "The list could not be read. It is tried again by itself."],
] as const)("shows the failure notice for %s without a feed", async (reason, text) => {
  const { registry, ui } = setupFeed(
    feedState({
      feed: null,
      checkedAt: null,
      failure: { reason, attemptedAt: "2026-03-04T16:12:00Z" },
    }),
  );
  using _dispose = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(ui, { router: "/operations" });

  const notice = screen.getByRole("status");
  await expect.element(notice).toBeVisible();
  expect(notice.element().textContent).toContain(text);
  await expect.element(screen.getByText("Nothing needs you.")).not.toBeInTheDocument();
});

it("keeps the last feed on screen when a later check fails", async () => {
  const { registry, ui } = setupFeed(
    feedState({
      failure: { reason: "read_failed", attemptedAt: "2026-03-04T16:12:00Z" },
    }),
  );
  using _dispose = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(ui, { router: "/operations" });

  await expect.element(screen.getByText("Sample checker")).toBeVisible();
  const notice = screen.getByRole("status").filter({ hasText: "The last check failed." });
  await expect.element(notice).toBeVisible();
  expect(notice.element().textContent).toContain(
    "The last check failed. Showing the last list that was read.",
  );
});

it("keeps the last feed on screen and says when disconnected", async () => {
  const { registry, ui } = setupFeed(feedState({ status: "disconnected" }));
  using _dispose = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(ui, { router: "/operations" });

  await expect.element(screen.getByText("Sample checker")).toBeVisible();
  const notice = screen.getByRole("status").filter({ hasText: "The environment is disconnected." });
  await expect.element(notice).toBeVisible();
  expect(notice.element().textContent).toContain("The environment is disconnected.");
});

const failedCheck = { reason: "read_failed", attemptedAt: "2026-03-04T16:14:00Z" } as const;
const failedCheckNotice = "The last check failed. Showing the last list that was read.";

it.each([
  ["ready", null, null],
  ["ready", failedCheck, failedCheckNotice],
  ["disconnected", null, "The environment is disconnected."],
  ["loading", failedCheck, failedCheckNotice],
  ["loading", null, "Connecting to the environment…"],
] as const)(
  "describes a recent empty feed when %s with failure %j",
  async (status, failure, notice) => {
    const { registry, ui } = setupFeed(
      feedState({
        status,
        failure,
        feed: { ...sampleFeed, sections: { ...sampleFeed.sections, "Needs you": [] } },
      }),
    );
    using _dispose = { [Symbol.dispose]: () => registry.dispose() };
    using _clock = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-03-04T16:14");
    await using screen = await render(ui, { router: "/operations" });

    const text = (screen.container.textContent ?? "").replaceAll(/\p{Cf}/gu, "");
    if (notice === null) {
      expect(text).toContain("Updated 11:12 AM ET");
      expect(text).toContain("Nothing needs you.");
    } else {
      expect.soft(text).not.toContain("Updated 11:12 AM ET");
      expect.soft(text).not.toContain("Nothing needs you.");
      expect.soft(text).toContain("Out of date. Last read 11:12 AM ET.");
      expect.soft(text).toContain(notice);
    }
  },
);

it("shows the existing access text and no section heading when denied", async () => {
  const { registry, ui } = setupFeed(feedState({ status: "denied", feed: null, checkedAt: null }));
  using _dispose = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(ui, { router: "/operations" });

  await expect
    .element(screen.getByText("You do not have access to Operations on this environment."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Needs you" }))
    .not.toBeInTheDocument();
});

it("replaces the loading notice with the feed when it arrives", async () => {
  const { state, registry, ui } = setupFeed(
    feedState({ status: "loading", feed: null, checkedAt: null }),
  );
  using _dispose = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(ui, { router: "/operations" });

  await expect.element(screen.getByText("Loading what is happening…")).toBeVisible();
  await act(() => {
    registry.set(state, feedState());
  });
  await expect.element(screen.getByText("Loading what is happening…")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Sample checker")).toBeVisible();
});
