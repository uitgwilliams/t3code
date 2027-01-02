import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthHaloWatchRowsScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopHaloWatchBridge, HaloWatchNativeResult } from "@t3tools/contracts/ipc";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";
import { act, fakeTimers, stubGlobal } from "../../../test/render";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The shared browser fixture replaces the network transport while the production routes and session guards run.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const watchSummary = {
  schema: "uit.halo.watch-summary.v1",
  state: "urgent",
  open_url: "https://halo.example/watch",
  checked_at: "2026-12-26T22:30:00Z",
  good_until: "2026-12-26T23:30:00Z",
  urgent_count: 1,
  failures: 0,
} as const;

const watchRows = {
  schema: "uit.halo.watch-g3-rows.v1",
  state: watchSummary.state,
  checked_at: watchSummary.checked_at,
  good_until: watchSummary.good_until,
  urgent_count: 1,
  failures: 0,
  tickets_total: 1,
  truncated: false,
  tickets: [
    {
      ticket: 123,
      group: "urgent",
      reason: "outage",
      wait_text: "Open 2 hours",
      also: [],
      yours: true,
      mine: true,
    },
  ],
} as const;

const nativeTicket = {
  status: "ticket",
  displayLifetimeMs: 60_000,
  ticket: {
    id: 123,
    summary: "<strong>Display sentinel</strong>",
    details: "https://halo.example/synthetic-sentinel\n<b>Plain detail</b>",
    openUrl: "https://halo.example/ticket?id=123",
  },
} as const satisfies HaloWatchNativeResult;

function installHaloWatchBridge() {
  let status: Awaited<ReturnType<DesktopHaloWatchBridge["status"]>> = "signedIn";
  let available = true;
  const listeners = new Set<() => void>();
  const readTicket = vi.fn<DesktopHaloWatchBridge["readTicket"]>(async () => nativeTicket);
  const bridge: DesktopHaloWatchBridge = {
    isAvailable: () => available,
    onAvailabilityChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    status: async () => status,
    signIn: async () => (status = "signedIn"),
    signOut: async () => (status = "signedOut"),
    readTicket,
  };
  return {
    readTicket,
    revoke: () => {
      available = false;
      listeners.forEach((listener) => listener());
    },
    [Symbol.dispose]: stubGlobal("desktopBridge", {
      haloWatch: bridge,
      getClientPlatform: () => "darwin",
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getLocalEnvironmentBearerToken: async () => "synthetic",
      getConnectionCatalog: async () => null,
      setConnectionCatalog: async () => true,
      getWindowZoomFactor: () => 1,
      onMenuAction: () => () => {},
      onQuitShortcut: () => () => {},
      onTrackpadScrollBegin: () => () => {},
      onTrackpadScrollEnd: () => () => {},
      onNotificationBadgeClear: () => () => {},
      setNotificationBadge: async () => {},
    })[Symbol.dispose],
  };
}

it("keeps a disabled Watch off the sidebar even on its direct route", async () => {
  using _env = installFakeEnvironment([], {
    sessionScopes: [...AuthStandardClientScopes, AuthHaloWatchRowsScope],
  });
  const read = vi.fn(() => Effect.succeed({ state: "disabled" }));
  using _summary = answerRpc(WS_METHODS.haloWatchSummary, read);
  await using app = await openApp("/halo-watch");
  await expect.element(app.getByText("Watch is disabled on this environment.")).toBeInTheDocument();
  if (
    app
      .getByRole("button", { name: "Toggle main sidebar" })
      .element()
      .getAttribute("aria-pressed") === "false"
  ) {
    await app.getByRole("button", { name: "Toggle main sidebar" }).click();
  }
  expect(app.getByRole("link", { name: "Halo Watch" }).query()).toBeNull();
  expect(app.getByRole("link", { name: "Open in Halo" }).query()).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
});

it("clears an open Halo Watch ticket on expiry and stops polling after server disable", async () => {
  using _env = installFakeEnvironment([], {
    sessionScopes: [...AuthStandardClientScopes, AuthHaloWatchRowsScope],
  });
  using bridge = installHaloWatchBridge();
  bridge.readTicket.mockResolvedValueOnce({ ...nativeTicket, displayLifetimeMs: 500 });
  bridge.readTicket.mockResolvedValueOnce({ ...nativeTicket, displayLifetimeMs: 120_000 });
  using _summary = answerRpc(WS_METHODS.haloWatchSummary, () => Effect.succeed(watchSummary));
  using _rows = answerRpc(WS_METHODS.haloWatchRows, () => Effect.succeed(watchRows));
  using _timers = fakeTimers();
  await using app = await openApp("/halo-watch");
  const read = app.getByRole("button", { name: "Read ticket 123" });
  const detail = app.getByRole("region", { name: "Halo ticket detail" });

  await read.click();
  await expect.element(detail.getByRole("heading")).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(500));
  await expect.element(detail).not.toBeInTheDocument();

  await read.click();
  await expect.element(detail.getByRole("heading")).toBeVisible();
  const disabledRead = vi.fn(() => Effect.succeed({ state: "disabled" }));
  using _disabled = answerRpc(WS_METHODS.haloWatchSummary, disabledRead);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  await expect.element(app.getByText("Watch is disabled on this environment.")).toBeVisible();
  await expect.element(detail).not.toBeInTheDocument();
  expect(read.query()).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(disabledRead).toHaveBeenCalledTimes(1);
});

it("shows the Watch summary and landing link without requesting rows in a browser with a rows grant", async () => {
  using _env = installFakeEnvironment([], {
    sessionScopes: [...AuthStandardClientScopes, AuthHaloWatchRowsScope],
  });
  using _summary = answerRpc(WS_METHODS.haloWatchSummary, () => Effect.succeed(watchSummary));
  const readRows = vi.fn(() => Effect.succeed(watchRows));
  using _rows = answerRpc(WS_METHODS.haloWatchRows, readRows);
  await using app = await openApp("/halo-watch");
  await expect.element(app.getByText("Urgent tickets: 1", { exact: true })).toBeVisible();
  await expect
    .element(app.getByRole("link", { name: "Open in Halo" }))
    .toHaveAttribute("href", watchSummary.open_url);
  expect(app.getByText("Outage", { exact: true }).query()).toBeNull();
  expect(readRows).not.toHaveBeenCalled();
});

it("renders Halo Watch ticket plain text and discards ticket content on sign-out, environment change, and capability loss", async () => {
  using _env = installFakeEnvironment([], {
    sessionScopes: [...AuthStandardClientScopes, AuthHaloWatchRowsScope],
  });
  using bridge = installHaloWatchBridge();
  using _summary = answerRpc(WS_METHODS.haloWatchSummary, () => Effect.succeed(watchSummary));
  using _rows = answerRpc(WS_METHODS.haloWatchRows, () => Effect.succeed(watchRows));
  const other = EnvironmentId.make("other-watch");
  await using cleanup = new AsyncDisposableStack();
  await using app = await openApp("/halo-watch");

  await expect.element(app.getByText("Urgent tickets: 1", { exact: true })).toBeVisible();
  await expect.element(app.getByRole("button", { name: "Sign out of Halo" })).toBeVisible();
  await app.getByRole("button", { name: "Read ticket 123" }).click();
  const detail = app.getByRole("region", { name: "Halo ticket detail" });
  await expect.element(detail.getByRole("heading")).toHaveTextContent(nativeTicket.ticket.summary);
  expect(detail.element().querySelector("strong,b,img")).toBeNull();
  await expect.element(detail.getByText(/synthetic-sentinel/)).toBeVisible();
  expect(
    detail
      .getByRole("link")
      .elements()
      .map((link) => link.getAttribute("href")),
  ).toEqual([nativeTicket.ticket.openUrl]);

  await app.getByRole("button", { name: "Sign out of Halo" }).click();
  await expect.element(detail).not.toBeInTheDocument();
  await app.getByRole("button", { name: "Sign in to Halo" }).click();
  await app.getByRole("button", { name: "Read ticket 123" }).click();
  await expect.element(detail.getByRole("heading")).toBeVisible();

  const connectionId = "bearer:other-watch";
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({
        environmentId: other,
        label: "Other Watch",
        connectionId,
      }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: other,
        label: "Other Watch",
        httpBaseUrl: "https://other.example",
        wsBaseUrl: "wss://other.example",
      }),
      credential: new BearerConnectionCredential({ token: "synthetic" }),
    }),
  );
  cleanup.defer(async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, other);
  });
  await act(() => app.router.navigate({ to: "/halo-watch", search: { env: other } }));
  await expect.element(detail).not.toBeInTheDocument();

  await act(() => app.router.navigate({ to: "/halo-watch", search: { env: ENVIRONMENT_ID } }));
  const late = Promise.withResolvers<HaloWatchNativeResult>();
  bridge.readTicket.mockReturnValueOnce(late.promise);
  await app.getByRole("button", { name: "Read ticket 123" }).click();
  await expect.element(detail.getByText("Reading ticket from Halo…")).toBeVisible();
  await act(() => {
    bridge.revoke();
    late.resolve(nativeTicket);
  });
  await expect.element(detail).not.toBeInTheDocument();
  expect(app.getByRole("button", { name: "Read ticket 123" }).query()).toBeNull();
});
