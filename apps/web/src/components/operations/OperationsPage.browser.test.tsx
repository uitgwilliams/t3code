import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OperationsSummary } from "@t3tools/contracts/operations/m1";
import type { OperationsQueryState } from "@t3tools/client-runtime/operations-dashboard/state";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { VisibleOperationsQuery } from "./OperationsPage";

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
