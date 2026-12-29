import { minuteTick } from "@t3tools/client-runtime/clock";
import { RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";

import { render } from "../../../test/render";
import { stubAppAtom } from "../../../test/stubAppAtom";
import { useThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { desktopUpdateStateAtom } from "../../state/desktopUpdate";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter } from "./SidebarChrome";
import { SidebarUsageCounters } from "./SidebarUsageCounters";

const environmentId = EnvironmentId.make("fixture");
const key = "t3code:sidebar-usage:v1";
const drivers = ["codex", "claudeAgent", "antigravity"];
const decodeProvider = Schema.decodeUnknownSync(ServerProvider);

function setupCounters(used = [32, 59, 43]) {
  const checkedAt = "2026-11-27T16:00:00Z";
  const providers = drivers.map((driver, index) =>
    decodeProvider({
      instanceId: driver,
      driver,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: driver === "antigravity" ? "gemini-weekly" : "weekly",
            label: driver === "antigravity" ? "Gemini weekly" : "Weekly",
            kind: "weekly",
            usedPercent: used[index],
            ...(driver === "codex" ? { resetsAt: "2026-12-03T19:00:00Z" } : {}),
          },
        ],
      },
    }),
  );
  return stubAppAtom(
    environmentPresentations.presentationsWithProvidersAtom,
    new Map([[environmentId, { ...presentation, serverConfig: { ...config, providers } }]]),
  );
}

const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId,
    label: "Fixture",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.50",
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    capabilities: {
      operations: {
        read: true,
        views: ["overview"],
        hostSourcesConfigured: false,
        hostSourcesAvailable: [],
      },
    },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: "/fixture",
  keybindingsConfigPath: "/fixture/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  settings: {},
  observability: {
    logsDirectoryPath: "/fixture/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
});
const presentation = {
  entry: {
    target: new RelayConnectionTarget({ environmentId, label: "Fixture" }),
    profile: Option.none(),
    enabled: true,
  },
  connection: { phase: "connected", error: null, traceId: null } as const,
  refusedRouteIds: [],
  serverConfig: config,
};

const update: DesktopUpdateState = {
  enabled: true,
  status: "available",
  channel: "nightly",
  currentVersion: "0.0.50-nightly.1",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: "0.0.50-nightly.2",
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

it("shows reset details, toggles auto-order, and preserves manual drag order", async () => {
  using _fixture = setupCounters();
  using _clock = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-12-03T18:00");
  const onClick = vi.fn();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ul>
        <SidebarUsageCounters onClick={onClick} fallback={null} />
      </ul>
    </AppAtomRegistryProvider>,
  );

  const codex = screen.getByRole("button", { name: /Codex.*Weekly.*68% remaining/ });
  const claude = screen.getByRole("button", { name: /Claude.*Weekly.*41% remaining/ });
  const autoOrder = page.getByRole("menuitemcheckbox", { name: "Auto-order by remaining" });

  await expect
    .element(screen.getByRole("button").first())
    .toHaveAccessibleName(/Claude.*41% remaining/);
  await userEvent.dragAndDrop(claude, codex, { steps: 12 });
  await expect
    .element(screen.getByRole("button").first())
    .toHaveAccessibleName(/Claude.*41% remaining/);
  expect(localStorage.getItem(key)).toBeNull();

  await codex.hover();
  await expect.element(page.getByText("68% remaining", { exact: true })).toBeVisible();
  const resetLabel = page.getByText("Resets in 1h 0m");
  await expect.element(resetLabel).toBeVisible();
  await claude.hover();
  await expect.element(page.getByText("41% remaining", { exact: true })).toBeVisible();
  await expect.element(resetLabel).not.toBeInTheDocument();

  await userEvent.click(codex, { button: "right" });
  await expect.element(autoOrder).toHaveAttribute("aria-checked", "true");
  await autoOrder.click();
  await expect
    .element(screen.getByRole("button").first())
    .toHaveAccessibleName(/Codex.*68% remaining/);
  expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toMatchObject({ autoOrder: false });

  // dnd-kit swallows clicks for 50 ms after a pointer drag, so click before dragging.
  await codex.click();
  expect(onClick).toHaveBeenCalledOnce();

  codex.element().focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowRight}");
  await userEvent.keyboard(" ");
  await expect
    .element(screen.getByRole("button").first())
    .toHaveAccessibleName(/Claude.*41% remaining/);

  await userEvent.dragAndDrop(claude, codex, { steps: 12 });
  await expect
    .element(screen.getByRole("button").first())
    .toHaveAccessibleName(/Codex.*68% remaining/);

  await userEvent.click(codex, { button: "right" });
  await expect.element(autoOrder).toHaveAttribute("aria-checked", "false");
  await autoOrder.click();
  await expect
    .element(screen.getByRole("button").first())
    .toHaveAccessibleName(/Claude.*41% remaining/);

  await userEvent.click(codex, { button: "right" });
  await autoOrder.click();
  await expect
    .element(screen.getByRole("button").first())
    .toHaveAccessibleName(/Codex.*68% remaining/);
  expect(onClick).toHaveBeenCalledOnce();

  await screen.rerender(
    <AppAtomRegistryProvider>
      <ul style={{ width: 68 }}>
        <SidebarUsageCounters onClick={onClick} fallback={null} />
      </ul>
    </AppAtomRegistryProvider>,
  );
  const antigravity = screen.getByRole("button", { name: /Gemini weekly.*57% remaining/i });
  expect(antigravity.element().getBoundingClientRect().top).toBeGreaterThan(
    codex.element().getBoundingClientRect().top,
  );
  antigravity.element().focus();
  await userEvent.keyboard(" ");
  await expect.element(antigravity).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{ArrowUp}");
  await userEvent.keyboard(" ");
  await expect.element(screen.getByRole("button").first()).toHaveAccessibleName(/Gemini weekly/i);

  await userEvent.dragAndDrop(claude, antigravity, { steps: 12 });
  await expect
    .element(screen.getByRole("button").first())
    .toHaveAccessibleName(/Claude.*41% remaining/);
});

it.each([false, true])("draws the selected percentage and tooltip with spent=%s", async (spent) => {
  using _fixture = setupCounters([18, 100, 0]);
  using _clock = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-12-03T18:00");
  localStorage.setItem(key, JSON.stringify({ providers: drivers, pins: [], unpinned: [], spent }));
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ul>
        <SidebarUsageCounters onClick={() => {}} fallback={null} />
      </ul>
    </AppAtomRegistryProvider>,
  );
  const codex = screen.getByRole("button", {
    name: spent ? /Codex.*Weekly.*18% spent/ : /Codex.*Weekly.*82% remaining/,
  });
  await codex.hover();
  const reset = page.getByText("Resets in 1h 0m", { exact: true });
  await expect.element(reset).toBeVisible();
  expect(reset.element().parentElement?.textContent).toBe(
    spent ? "18% spentResets in 1h 0m" : "82% remainingResets in 1h 0m",
  );
  const rings = screen
    .getByRole("button")
    .elements()
    .map((button) => button.querySelector('svg[aria-hidden="true"]:has(circle)'));
  expect(
    rings.map((ring) => ring?.querySelector("circle + circle")?.getAttribute("stroke-dasharray")),
  ).toEqual(spent ? ["100 100", "18 100", undefined] : [undefined, "82 100", "100 100"]);
});

it("leaves a visible gap in a ring that is nearly full", async () => {
  using _fixture = setupCounters([1, 59, 0]);
  using _clock = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-12-03T18:00");
  localStorage.setItem(
    key,
    JSON.stringify({ providers: drivers, pins: [], unpinned: [], spent: false }),
  );
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ul>
        <SidebarUsageCounters onClick={() => {}} fallback={null} />
      </ul>
    </AppAtomRegistryProvider>,
  );
  const rings = screen
    .getByRole("button")
    .elements()
    .map((button) => button.querySelector('svg[aria-hidden="true"]:has(circle)'));
  expect(
    rings.map((ring) => ring?.querySelector("circle + circle")?.getAttribute("stroke-linecap")),
  ).toEqual(["round", "butt", "butt"]);
  expect(
    rings.map((ring) => ring?.querySelector("circle + circle")?.getAttribute("stroke-dasharray")),
  ).toEqual(["41 100", "99 100", "100 100"]);
});

it.each([299, 208])("keeps the footer controls and rings visible at %i px", async (width) => {
  using _fixture = setupCounters();
  using _presentations = stubAppAtom(
    environmentPresentations.presentationsAtom,
    new Map([[environmentId, presentation]]),
  );
  using _configs = stubAppAtom(
    environmentPresentations.serverConfigsAtom,
    new Map([[environmentId, config]]),
  );
  using _update = stubAppAtom(desktopUpdateStateAtom, AsyncResult.success(update));
  using _pressure = stubAppAtom(
    environmentHostPressureAtom,
    width === 208
      ? new Map([[environmentId, { ...CALM_HOST_PRESSURE, memory: "severe" }]])
      : new Map(),
  );
  useThreadUndoNotice.setState({ notice: { action: "Archived", count: 1, undo: async () => {} } });
  using _undo = { [Symbol.dispose]: () => useThreadUndoNotice.setState({ notice: null }) };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <div className="bg-sidebar" style={{ width }}>
          <SidebarChromeFooter isElectron />
        </div>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  const codex = screen.getByRole("button", { name: /Codex.*68% remaining/ }).element();
  const counters = codex.closest("li")!;
  const settings = screen.getByRole("button", { name: "Settings" }).element();
  await expect.element(screen.getByRole("button", { name: /ready to download/i })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /undo/i })).toBeVisible();
  const operations = screen.getByRole("button", { name: "Operations" }).element();
  expect(operations.getBoundingClientRect().top).toBe(settings.getBoundingClientRect().top);
  expect(counters.querySelectorAll("button")).toHaveLength(3);
  expect(counters.scrollWidth).toBeLessThanOrEqual(counters.clientWidth);
  await expect
    .element(
      screen.getByRole("button", {
        name: width === 299 ? "Wrapped 2026" : "Fixture is low on memory",
      }),
    )
    .toBeVisible();
  if (width === 299) {
    expect(counters.getBoundingClientRect().top).toBe(settings.getBoundingClientRect().top);
  } else {
    expect(counters.getBoundingClientRect().bottom).toBeLessThan(
      settings.getBoundingClientRect().top,
    );
  }
});
