import { RegistryContext } from "@effect/atom-react";
import { Fragment } from "react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  MessageCircleIcon,
} from "lucide-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import appCss from "../../index.css?inline";
import { useNowMinute } from "../../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "../../state/environments";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { makeThreadFixture } from "../../test-fixtures";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import type { SidebarThreadSummary } from "../../types";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { TooltipProvider } from "../ui/tooltip";
import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  DEFAULT_THREAD_CARD_LAYOUT,
  resolveSidebarRowLayout,
} from "./sidebarRowLayout";
import { sidebarInputSignatures } from "./sidebarInputFlash.logic";
import { SidebarThreadRow, type SidebarProviderEntry } from "./SidebarThreadRow";

vi.mock("../../hooks/useNowMinute", { spy: true });
vi.mock("../../lib/openPullRequestLink", { spy: true });
vi.mock("../../state/environments", { spy: true });
vi.mock("../../state/session", { spy: true });

// The filled check has no lucide class; its cut-out glyph identifies it.
const DONE_ICON = 'svg:has(> mask > path[d="m7.5 12 3 3 6-6"])';
const NOW_MINUTE = "2026-11-30T19:12";
const LOCAL_ENV = EnvironmentId.make("env-local");
const REMOTE_ENV = EnvironmentId.make("env-remote");
const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_ID = ProviderInstanceId.make("codex");
const ANTIGRAVITY_ID = ProviderInstanceId.make("antigravity");

const PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map([
  [
    CLAUDE_ID,
    {
      instanceId: CLAUDE_ID,
      driverKind: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      displayName: "Claude",
      accentColor: undefined,
      acpRegistryAgentId: undefined,
      acpRegistryIconUrl: undefined,
      models: [],
    },
  ],
  [
    CODEX_ID,
    {
      instanceId: CODEX_ID,
      driverKind: ProviderDriverKind.make("codex"),
      enabled: true,
      displayName: "Codex",
      accentColor: undefined,
      acpRegistryAgentId: undefined,
      acpRegistryIconUrl: undefined,
      models: [],
    },
  ],
  [
    ANTIGRAVITY_ID,
    {
      instanceId: ANTIGRAVITY_ID,
      driverKind: ProviderDriverKind.make("antigravity"),
      enabled: true,
      displayName: "Antigravity",
      accentColor: undefined,
      acpRegistryAgentId: undefined,
      acpRegistryIconUrl: undefined,
      models: [],
    },
  ],
]);

function makeRowProps(thread: SidebarThreadSummary) {
  return {
    thread,
    variant: "card" as const,
    layout: DEFAULT_SIDEBAR_ROW_LAYOUT,
    variantAction: "settle" as const,
    snoozedUntil: null,
    settlementSupported: true,
    snoozeSupported: true,
    multiplePullRequestsSupported: true,
    isPinned: false,
    dropVerb: null,
    sweepAction: null,
    snoozeWakeLabelText: null,
    wokeAt: null,
    isActive: false,
    isRouteThread: false,
    readOpensPullRequestsInRightPanel: () => false,
    jumpLabel: null,
    environmentLabel: "uit-gwmbp",
    environmentMachine: "desktop" as const,
    project: {
      id: thread.projectId,
      environmentId: thread.environmentId,
      title: "t3code",
      workspaceRoot: "/projects/t3code",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-30T18:00:00.000Z",
      updatedAt: "2026-11-30T19:00:00.000Z",
    },
    projectDisplayName: "t3code",
    providerEntryByInstanceId: PROVIDER_ENTRIES,
    timestampFormat: "12-hour" as const,
    onThreadClick: vi.fn(),
    onThreadActivate: vi.fn(),
    onStartRename: vi.fn(),
    onRenameTitleChange: vi.fn(),
    onCommitRename: vi.fn(),
    onCancelRename: vi.fn(),
    isRenaming: false,
    renamingTitle: "",
    onContextMenu: vi.fn(),
    onSettle: vi.fn(),
    onActionSweepStart: vi.fn(),
    onUnsettle: vi.fn(),
    onSnooze: vi.fn(),
    onUnsnooze: vi.fn(),
    onAcknowledgeWoke: vi.fn(),
  };
}

function makeLeadSummary() {
  return (
    <span
      data-testid="lead-summary"
      className="inline-flex shrink-0 items-center gap-2 tabular-nums"
    >
      <span role="img" aria-label="2 working" className="inline-flex items-center gap-0.75">
        <CircleDashedIcon className="size-3 shrink-0 text-info-foreground" aria-hidden />
        <span>2</span>
      </span>
      <span role="img" aria-label="1 waiting" className="inline-flex items-center gap-0.75">
        <CircleAlertIcon className="size-3 shrink-0 text-warning-foreground" aria-hidden />
        <span>1</span>
      </span>
      <span role="img" aria-label="1 failed" className="inline-flex items-center gap-0.75">
        <CircleAlertIcon className="size-3 shrink-0 text-error-foreground" aria-hidden />
        <span>1</span>
      </span>
      <span role="img" aria-label="3 done" className="inline-flex items-center gap-0.75">
        <CircleCheckIcon className="size-3 shrink-0 text-success-foreground" aria-hidden />
        <span>3</span>
      </span>
      <span role="img" aria-label="4 project threads" className="inline-flex items-center gap-0.75">
        <MessageCircleIcon className="size-3 shrink-0 text-sidebar-muted-foreground" aria-hidden />
        <span>4</span>
      </span>
    </span>
  );
}

function makeLeadDetails(overrides?: { hasLiveSubthreads?: boolean }) {
  return {
    expanded: false,
    onToggle: vi.fn(),
    hasLiveSubthreads: overrides?.hasLiveSubthreads ?? true,
    toggle: (
      <button
        type="button"
        aria-label="Toggle project lead group"
        aria-expanded={false}
        className="-my-1 -ms-1.5 -me-1.5 inline-flex size-7 shrink-0 items-center justify-center"
      >
        <ChevronDownIcon aria-hidden className="size-3 -rotate-90" />
      </button>
    ),
    summary: makeLeadSummary(),
  };
}

function centerY(element: Element) {
  const rect = element.getBoundingClientRect();
  return rect.top + rect.height / 2;
}

async function useDesktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

describe("SidebarThreadRow PM lead single-line layout", () => {
  it("renders a single-line PM row matching single-line thread height with corner provider badge, no duplicate provider icon, all summary counts, no subtitle line, and project in hover tooltip", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const projectId = ProjectId.make("project-t3code");
    const idlePm = makeThreadFixture({
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("pm-idle"),
      title: "G3 PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      updatedAt: "2026-11-30T19:00:00.000Z",
    });
    const workingPm = makeThreadFixture({
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("pm-working"),
      title: "Router PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      updatedAt: "2026-11-30T19:05:00.000Z",
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: CLAUDE_ID,
        providerName: "Claude",
        lastError: null,
        updatedAt: "2026-11-30T19:05:00.000Z",
      },
    });
    const normalRow = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("worker-normal"),
      title: "Fix sidebar rows",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      updatedAt: "2026-11-30T19:06:00.000Z",
    });

    await using screen = await render(
      <TooltipProvider>
        <SharedTooltipProvider>
          <ul className="w-80">
            <SidebarThreadRow
              {...makeRowProps(idlePm)}
              leadDetails={makeLeadDetails({ hasLiveSubthreads: false })}
              leadRelated
            />
            <SidebarThreadRow
              {...makeRowProps(workingPm)}
              leadDetails={makeLeadDetails()}
              leadRelated
            />
            <SidebarThreadRow
              {...makeRowProps(normalRow)}
              variant="folder"
              nested
              nestedHub={{ kind: "subagent", depth: 1 }}
              leadRelated
            />
          </ul>
        </SharedTooltipProvider>
      </TooltipProvider>,
    );

    const idleItem = screen.container.querySelector<HTMLElement>(
      `[data-thread-item$=":${idlePm.id}"]`,
    )!;
    const idleRow = idleItem.querySelector<HTMLElement>("[data-sidebar-row]")!;
    const workingItem = screen.container.querySelector<HTMLElement>(
      `[data-thread-item$=":${workingPm.id}"]`,
    )!;
    const workingRow = workingItem.querySelector<HTMLElement>("[data-sidebar-row]")!;
    const normalItem = screen.container.querySelector<HTMLElement>(
      `[data-thread-item$=":${normalRow.id}"]`,
    )!;
    const normalRowEl = normalItem.querySelector<HTMLElement>("[data-sidebar-row]")!;

    // Single-line height matches a normal single-line thread row.
    expect(
      Math.abs(idleRow.getBoundingClientRect().height - normalRowEl.getBoundingClientRect().height),
    ).toBeLessThanOrEqual(1);
    expect(idleRow.getBoundingClientRect().height).toBeLessThanOrEqual(36);

    // No visible repo/project subtitle inside the PM row.
    expect(idleRow.textContent).not.toContain("t3code");

    const chevron = idleRow.querySelector<HTMLElement>('[aria-label="Toggle project lead group"]')!;
    const leadMarker = idleRow.querySelector<HTMLElement>(
      '[role="img"][aria-label="Project lead · Claude"]',
    )!;
    const title = [...idleRow.querySelectorAll("span")].find((span) => span.textContent === "G3")!;
    const providerBadge = leadMarker.querySelector<HTMLElement>(
      '[data-testid="sidebar-lead-provider-badge"]',
    )!;
    const summary = idleRow.querySelector<HTMLElement>('[data-testid="lead-summary"]')!;
    const hostIcon = idleRow.querySelector<HTMLElement>('[role="img"][aria-label="uit-gwmbp"]')!;
    const age = idleRow.querySelector<HTMLElement>(".min-w-7.text-right")!;

    expect(title.className).toContain("font-normal");
    expect(idleRow.getAttribute("data-lead-idle")).toBe("true");
    expect(idleRow.classList.contains("opacity-50")).toBe(true);
    expect(workingRow.classList.contains("opacity-50")).toBe(false);
    expect(normalRowEl.classList.contains("opacity-50")).toBe(true);
    expect(leadMarker.querySelector("[data-lead-status-dot]")).toBeNull();
    expect(providerBadge.querySelector("svg")).not.toBeNull();
    // Provider icon is not shown a second time on the right side of the PM row.
    expect(idleRow.querySelector('[data-testid="sidebar-lead-provider-icon"]')).toBeNull();
    // Working PM also renders the corner provider badge with no status dot or right-side duplicate.
    const workingLeadMarker = workingRow.querySelector<HTMLElement>(
      '[role="img"][aria-label="Project lead · Claude"]',
    )!;
    expect(
      workingLeadMarker.querySelector('[data-testid="sidebar-lead-provider-badge"] svg'),
    ).not.toBeNull();
    expect(workingRow.querySelector("[data-lead-status-dot]")).toBeNull();
    expect(workingRow.querySelector('[data-testid="sidebar-lead-provider-icon"]')).toBeNull();
    // Provider icon is not duplicated next to relative time.
    expect(age.previousElementSibling).toBeNull();

    // All summary counts are present and visible on the single line.
    for (const label of ["2 working", "1 waiting", "1 failed", "3 done", "4 project threads"]) {
      const countEl = summary.querySelector<HTMLElement>(`[role="img"][aria-label="${label}"]`);
      expect(countEl, `missing summary count ${label}`).not.toBeNull();
      expect(countEl!.getBoundingClientRect().width).toBeGreaterThan(0);
    }

    // All elements sit on a single horizontal line in the approved left-to-right order,
    // with the off-default host icon inline right before the title.
    const rowMidY = centerY(idleRow);
    for (const element of [chevron, leadMarker, hostIcon, title, summary, age]) {
      expect(Math.abs(centerY(element) - rowMidY)).toBeLessThanOrEqual(4);
    }
    expect(chevron.getBoundingClientRect().right).toBeLessThanOrEqual(
      leadMarker.getBoundingClientRect().left + 1,
    );
    expect(leadMarker.getBoundingClientRect().right).toBeLessThanOrEqual(
      hostIcon.getBoundingClientRect().left + 1,
    );
    expect(hostIcon.getBoundingClientRect().right).toBeLessThanOrEqual(
      title.getBoundingClientRect().left + 1,
    );
    expect(title.getBoundingClientRect().right).toBeLessThanOrEqual(
      summary.getBoundingClientRect().left + 1,
    );
    expect(summary.getBoundingClientRect().right).toBeLessThanOrEqual(
      age.getBoundingClientRect().left + 1,
    );

    // Project subtitle moved to the hover tooltip.
    await userEvent.hover(idleRow);
    await expect.element(page.getByText("t3code", { exact: true })).toBeVisible();
  });

  it.each(["lead", "regular", "nested"] as const)(
    "restores the %s row during a sortable drag or file drag",
    async (kind) => {
      const thread = makeThreadFixture({
        environmentId: LOCAL_ENV,
        id: ThreadId.make("drag-idle"),
        title: "Idle thread",
      });
      const renderRow = (isDragging: boolean) => (
        <ul>
          <SidebarThreadRow
            {...makeRowProps(thread)}
            leadDetails={
              kind === "lead" ? makeLeadDetails({ hasLiveSubthreads: false }) : undefined
            }
            nested={kind === "nested"}
            nestedHub={kind === "nested" ? { kind: "subagent", depth: 1 } : undefined}
            sortable={{
              isDragging,
              listeners: undefined,
              setNodeRef: vi.fn(),
              transform: null,
              transition: undefined,
            }}
            onFileDropThreads={vi.fn()}
          />
        </ul>
      );
      await using screen = await render(renderRow(false));
      const row = screen.container.querySelector<HTMLElement>("[data-sidebar-row]")!;
      expect(row).toHaveClass("opacity-50");

      await screen.rerender(renderRow(true));
      expect(row).toHaveClass("opacity-100");
      expect(row).not.toHaveClass("opacity-50");

      await screen.rerender(renderRow(false));
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["fixture"], "fixture.txt"));
      row.dispatchEvent(new DragEvent("dragenter", { bubbles: true, dataTransfer }));
      await vi.waitFor(() => expect(row).not.toHaveClass("opacity-50"));
      window.dispatchEvent(new DragEvent("dragend"));
      await vi.waitFor(() => expect(row).toHaveClass("opacity-50"));
    },
  );

  it("truncates long PM titles before dropping summary counts, hides host icon on local PM, and shows jump kbd", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const localPm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId: ProjectId.make("project-long"),
      id: ThreadId.make("pm-local-long"),
      title: "Very Long Project Manager Name That Must Truncate First PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      updatedAt: "2026-11-30T19:00:00.000Z",
    });

    await using screen = await render(
      <ul className="w-64">
        <SidebarThreadRow
          {...makeRowProps(localPm)}
          environmentLabel="uit-gwserver"
          environmentMachine="server"
          jumpLabel="1"
          leadDetails={makeLeadDetails()}
          leadRelated
        />
      </ul>,
    );

    const row = screen.container.querySelector<HTMLElement>("[data-sidebar-row]")!;
    // Local PM omits the host icon.
    expect(row.querySelector('[role="img"][aria-label="uit-gwserver"]')).toBeNull();
    // Shortcut kbd renders at the right end.
    const kbd = row.querySelector<HTMLElement>("[data-jump-hint]")!;
    expect(kbd).not.toBeNull();
    expect(kbd.textContent).toBe("1");

    // Long title truncates while all summary counts stay inside the row with non-zero width.
    const rowRect = row.getBoundingClientRect();
    const summary = row.querySelector<HTMLElement>('[data-testid="lead-summary"]')!;
    const summaryRect = summary.getBoundingClientRect();
    expect(summaryRect.right).toBeLessThanOrEqual(rowRect.right + 1);
    for (const label of ["2 working", "1 waiting", "1 failed", "3 done", "4 project threads"]) {
      const countEl = summary.querySelector<HTMLElement>(`[role="img"][aria-label="${label}"]`)!;
      expect(countEl.getBoundingClientRect().width).toBeGreaterThan(0);
    }
  });

  it("replaces the PM status dot with a corner provider badge across providers and states, and falls back when provider metadata is missing", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const projectId = ProjectId.make("project-provider-badge");
    const completedRun = {
      runId: RunId.make("run-pm-badge"),
      status: "completed" as const,
      requestedAt: "2026-11-30T18:55:00.000Z",
      startedAt: "2026-11-30T18:55:00.000Z",
      completedAt: "2026-11-30T18:58:00.000Z",
      assistantMessageId: null,
    };

    const cases = [
      {
        thread: makeThreadFixture({
          environmentId: LOCAL_ENV,
          projectId,
          id: ThreadId.make("pm-badge-working"),
          title: "Working PM",
          modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
          runtime: {
            status: "running",
            activeRunId: null,
            providerInstanceId: CLAUDE_ID,
            providerName: "Claude",
            lastError: null,
            updatedAt: "2026-11-30T19:00:00.000Z",
          },
        }),
        providerMap: PROVIDER_ENTRIES,
        expectBadge: true,
        label: "Project lead · Claude",
      },
      {
        thread: makeThreadFixture({
          environmentId: LOCAL_ENV,
          projectId,
          id: ThreadId.make("pm-badge-codex-unread"),
          title: "Unread Codex PM",
          modelSelection: { instanceId: CODEX_ID, model: "gpt-5.4" },
          latestRun: completedRun,
          lastVisitedAt: "2026-11-30T18:50:00.000Z",
        }),
        providerMap: PROVIDER_ENTRIES,
        expectBadge: true,
        label: "Project lead · Codex",
      },
      {
        thread: makeThreadFixture({
          environmentId: LOCAL_ENV,
          projectId,
          id: ThreadId.make("pm-badge-antigravity-question"),
          title: "Question Antigravity PM",
          modelSelection: { instanceId: ANTIGRAVITY_ID, model: "gemini-3-pro" },
          hasPendingUserInput: true,
        }),
        providerMap: PROVIDER_ENTRIES,
        expectBadge: true,
        label: "Project lead · Antigravity",
      },
      {
        thread: makeThreadFixture({
          environmentId: LOCAL_ENV,
          projectId,
          id: ThreadId.make("pm-badge-failed"),
          title: "Failed PM",
          modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
          runtime: {
            status: "failed",
            activeRunId: null,
            providerInstanceId: CLAUDE_ID,
            providerName: "Claude",
            lastError: "Turn failed",
            updatedAt: "2026-11-30T19:00:00.000Z",
          },
          latestRun: { ...completedRun, status: "failed" },
          lastVisitedAt: "2026-11-30T18:50:00.000Z",
        }),
        providerMap: PROVIDER_ENTRIES,
        expectBadge: true,
        label: "Project lead · Claude",
      },
      {
        thread: makeThreadFixture({
          environmentId: LOCAL_ENV,
          projectId,
          id: ThreadId.make("pm-badge-no-provider"),
          title: "Unknown Provider PM",
          modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
        }),
        providerMap: new Map<string, SidebarProviderEntry>(),
        expectBadge: false,
        label: "Project lead",
      },
    ] as const;

    await using screen = await render(
      <ul className="w-80">
        {cases.map(({ thread, providerMap }) => (
          <SidebarThreadRow
            key={thread.id}
            {...makeRowProps(thread)}
            providerEntryByInstanceId={providerMap}
            leadDetails={makeLeadDetails()}
            leadRelated
          />
        ))}
      </ul>,
    );

    for (const { thread, expectBadge, label } of cases) {
      const row = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$=":${thread.id}"] [data-sidebar-row]`,
      )!;
      const leadMarker = row.querySelector<HTMLElement>(`[role="img"][aria-label="${label}"]`);
      expect(leadMarker).not.toBeNull();
      expect(row.querySelector("[data-lead-status-dot]")).toBeNull();
      expect(row.querySelector('[data-testid="sidebar-lead-provider-icon"]')).toBeNull();
      const badge = leadMarker!.querySelector<HTMLElement>(
        '[data-testid="sidebar-lead-provider-badge"]',
      );
      if (expectBadge) {
        expect(badge).not.toBeNull();
        expect(badge!.querySelector("svg")).not.toBeNull();
      } else {
        expect(badge).toBeNull();
      }
    }
  });

  it("highlights a PM row in amber when the PM itself needs attention and leaves idle or subagent-rollup PM rows unhighlighted", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const projectId = ProjectId.make("project-pm-attention");
    const approvalPm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-own-approval"),
      title: "Approval PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      hasPendingApprovals: true,
    });
    const inputPm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-own-input"),
      title: "Input PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      hasPendingUserInput: true,
    });
    const requestPm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-own-request"),
      title: "Request PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      pendingGuestMessageCount: 1,
    });
    const limitedPm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-own-limited"),
      title: "Limited PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: CLAUDE_ID,
        providerName: "Claude",
        lastError: "Rate limited",
        lastErrorClass: "usage_limit",
        updatedAt: "2026-11-30T19:00:00.000Z",
      },
    });
    const activeInputPm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-active-input"),
      title: "Active Input PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      hasPendingUserInput: true,
    });
    const idlePm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-idle-plain"),
      title: "Idle PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
    });
    const subagentRollupPm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-subagent-rollup"),
      title: "Subagent Rollup PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      pendingSubagentRequest: "approval",
    });

    await using screen = await render(
      <ul className="w-80">
        {[approvalPm, inputPm, requestPm, limitedPm, idlePm, subagentRollupPm].map((thread) => (
          <SidebarThreadRow
            key={thread.id}
            {...makeRowProps(thread)}
            leadDetails={makeLeadDetails()}
            leadRelated
          />
        ))}
        <SidebarThreadRow
          {...makeRowProps(activeInputPm)}
          isActive
          leadDetails={makeLeadDetails()}
          leadRelated
        />
      </ul>,
    );

    const rowFor = (threadId: ThreadId) =>
      screen.container.querySelector<HTMLElement>(
        `[data-thread-item$=":${threadId}"] [data-sidebar-row]`,
      )!;

    const idleRow = rowFor(idlePm.id);
    const idleBg = getComputedStyle(idleRow).backgroundImage;
    expect(idleRow.getAttribute("data-lead-attention")).toBeNull();
    expect(idleRow.className).not.toContain("sidebar-row-attention");
    expect(idleRow.className).not.toContain("ring-warning/40");

    for (const thread of [approvalPm, inputPm, requestPm, limitedPm]) {
      const row = rowFor(thread.id);
      expect(row.getAttribute("data-lead-attention")).toBe("true");
      expect(row.className).toContain("sidebar-row-attention");
      expect(row.className).not.toContain("ring-warning");
      expect(getComputedStyle(row).backgroundImage).not.toBe(idleBg);
    }

    const rollupRow = rowFor(subagentRollupPm.id);
    expect(rollupRow.getAttribute("data-lead-attention")).toBeNull();
    expect(rollupRow.className).not.toContain("sidebar-row-attention");
    expect(rollupRow.className).not.toContain("ring-warning/40");
    expect(getComputedStyle(rollupRow).backgroundImage).toBe(idleBg);

    const activeRow = rowFor(activeInputPm.id);
    expect(activeRow.getAttribute("data-lead-attention")).toBe("true");
    expect(activeRow.className).toContain("sidebar-row-attention-selected");
    expect(activeRow.className).not.toContain("ring-warning");
  });

  it("renders distinct frosted surfaces for selected, attention, and selected attention in light and dark", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const hadDarkClass = document.documentElement.classList.contains("dark");
    stack.defer(() => {
      document.documentElement.classList.toggle("dark", hadDarkClass);
    });

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const projectId = ProjectId.make("project-pm-attention-ring");
    const inactiveAttentionPm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-ring-inactive-attention"),
      title: "Inactive Attention PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      hasPendingUserInput: true,
    });
    const activeIdlePm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-ring-active-idle"),
      title: "Active Idle PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
    });
    const activeAttentionPm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-ring-active-attention"),
      title: "Active Attention PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      hasPendingUserInput: true,
    });
    const selectedAttentionPm = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("pm-ring-selected-attention"),
      title: "Selected Attention PM",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      hasPendingApprovals: true,
    });
    const selectedIdlePm = {
      ...activeIdlePm,
      id: ThreadId.make("pm-ring-selected-idle"),
      title: "Selected Idle PM",
    };
    const idleLeadDetails = makeLeadDetails({ hasLiveSubthreads: false });

    useThreadSelectionStore
      .getState()
      .toggleThread(
        scopedThreadKey(scopeThreadRef(selectedAttentionPm.environmentId, selectedAttentionPm.id)),
      );
    useThreadSelectionStore
      .getState()
      .toggleThread(
        scopedThreadKey(scopeThreadRef(selectedIdlePm.environmentId, selectedIdlePm.id)),
      );
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());

    await using screen = await render(
      <ul className="w-80">
        <SidebarThreadRow
          {...makeRowProps(inactiveAttentionPm)}
          leadDetails={idleLeadDetails}
          leadRelated
        />
        <SidebarThreadRow
          {...makeRowProps(activeIdlePm)}
          isActive
          leadDetails={idleLeadDetails}
          leadRelated
        />
        <SidebarThreadRow
          {...makeRowProps(activeAttentionPm)}
          isActive
          leadDetails={makeLeadDetails()}
          leadRelated
        />
        <SidebarThreadRow
          {...makeRowProps(selectedAttentionPm)}
          leadDetails={makeLeadDetails()}
          leadRelated
        />
        <SidebarThreadRow
          {...makeRowProps(selectedIdlePm)}
          leadDetails={idleLeadDetails}
          leadRelated
        />
      </ul>,
    );

    const rowFor = (threadId: ThreadId) =>
      screen.container.querySelector<HTMLElement>(
        `[data-thread-item$=":${threadId}"] [data-sidebar-row]`,
      )!;

    const inactiveAttentionRow = rowFor(inactiveAttentionPm.id);
    const activeIdleRow = rowFor(activeIdlePm.id);
    const activeAttentionRow = rowFor(activeAttentionPm.id);
    const selectedAttentionRow = rowFor(selectedAttentionPm.id);
    expect(inactiveAttentionRow).not.toHaveClass("opacity-50");
    expect(activeIdleRow).not.toHaveClass("opacity-50");
    expect(rowFor(selectedIdlePm.id)).not.toHaveClass("opacity-50");

    for (const dark of [false, true]) {
      document.documentElement.classList.toggle("dark", dark);
      const active = getComputedStyle(activeIdleRow);
      const attention = getComputedStyle(inactiveAttentionRow);
      const activeAttention = getComputedStyle(activeAttentionRow);
      const selectedAttention = getComputedStyle(selectedAttentionRow);
      expect(active.backgroundImage).toContain("linear-gradient");
      expect(attention.backgroundImage).toContain("rgba(242, 184, 75");
      expect(activeAttention.backgroundImage).not.toBe(attention.backgroundImage);
      expect(activeAttention.backgroundImage).not.toBe(active.backgroundImage);
      expect(selectedAttention.backgroundImage).toBe(activeAttention.backgroundImage);
      expect(activeAttention.boxShadow).toContain("inset");
      expect(activeAttention.boxShadow).not.toBe(attention.boxShadow);
      expect(activeAttention.backdropFilter).toBe("none");
      expect(activeAttention.animationName).toBe("none");
      expect(activeAttentionRow.className).not.toContain("ring-warning");
    }
  });

  it("skips usePrimaryEnvironmentId subscriptions when Sidebar resolves hideHostIcon explicitly", async () => {
    using stack = new DisposableStack();
    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(useOpenPrLink).mockReturnValue(() => false);
    stack.defer(() => vi.mocked(useOpenPrLink).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockClear();

    const projectId = ProjectId.make("project-no-sub");
    const viewedRun = {
      lastVisitedAt: "2026-11-30T19:01:00.000Z",
      runtime: null,
      latestRun: {
        runId: RunId.make("viewed-run"),
        status: "completed",
        requestedAt: "2026-11-30T18:55:00.000Z",
        startedAt: "2026-11-30T18:55:00.000Z",
        completedAt: "2026-11-30T18:58:00.000Z",
        assistantMessageId: null,
      },
    } as const;
    const cardThread = makeThreadFixture({
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("ordinary-card"),
      title: "Ordinary card thread",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
    });
    const folderThread = makeThreadFixture({
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("ordinary-folder"),
      title: "Ordinary folder thread",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
    });
    const workerThread = makeThreadFixture({
      ...viewedRun,
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("ordinary-worker"),
      title: "Worker subagent thread",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
    });
    const pmThread = makeThreadFixture({
      ...viewedRun,
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("pm-no-sub"),
      title: "PM row",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
    });
    const projectThread = makeThreadFixture({
      ...workerThread,
      id: ThreadId.make("nested-project-thread"),
      title: "PM project thread",
    });

    await using screen = await render(
      <ul className="w-80">
        <SidebarThreadRow {...makeRowProps(cardThread)} variant="card" hideHostIcon={false} />
        <SidebarThreadRow {...makeRowProps(folderThread)} variant="folder" hideHostIcon={false} />
        <SidebarThreadRow
          {...makeRowProps(workerThread)}
          variant="folder"
          nested
          nestedHub={{ kind: "subagent", depth: 1 }}
          leadRelated
          hideHostIcon={false}
        />
        <SidebarThreadRow
          {...makeRowProps(projectThread)}
          variant="folder"
          nested
          nestedHub={{ kind: "project_thread", depth: 1 }}
          leadRelated
          hideHostIcon={false}
        />
        <SidebarThreadRow
          {...makeRowProps(pmThread)}
          variant="folder"
          leadDetails={makeLeadDetails()}
          leadRelated
          hideHostIcon={false}
        />
      </ul>,
    );

    expect(screen.container.querySelectorAll("[data-sidebar-row]")).toHaveLength(5);
    expect(
      screen.container.querySelector(
        `[data-thread-item$=":${projectThread.id}"] svg.lucide-circle`,
      ),
    ).not.toBeNull();
    expect(
      screen.container.querySelector(`[data-thread-item$=":${workerThread.id}"] ${DONE_ICON}`),
    ).not.toBeNull();
    expect(usePrimaryEnvironmentId).not.toHaveBeenCalled();

    // Standalone rows without hideHostIcon fall back to reading the default environment.
    await using standaloneScreen = await render(
      <ul className="w-80">
        <SidebarThreadRow {...makeRowProps(pmThread)} leadDetails={makeLeadDetails()} leadRelated />
      </ul>,
    );
    expect(
      standaloneScreen.container.querySelector('[role="img"][aria-label="uit-gwmbp"]'),
    ).not.toBeNull();
    expect(usePrimaryEnvironmentId).toHaveBeenCalled();
  });
});

describe("SidebarThreadRow project folder rows", () => {
  it.each([
    { widthClass: "w-48", folder: "project", variant: "folder" },
    { widthClass: "w-64", folder: "project", variant: "folder" },
    { widthClass: "w-80", folder: "project", variant: "folder" },
    { widthClass: "w-64", folder: "project", variant: "folder-multiline" },
    { widthClass: "w-64", folder: "General host", variant: "folder" },
  ] as const)(
    "shows the thread icon and trailing status for $folder rows ($variant, $widthClass)",
    async ({ widthClass, folder, variant }) => {
      using stack = new DisposableStack();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      stack.defer(() => style.remove());

      vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
      stack.defer(() => vi.mocked(useNowMinute).mockRestore());
      vi.mocked(useOpenPrLink).mockReturnValue(() => false);
      stack.defer(() => vi.mocked(useOpenPrLink).mockRestore());
      vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
      stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

      const projectId = ProjectId.make("project-bitlocker");
      const idleThread = makeThreadFixture({
        environmentId: REMOTE_ENV,
        projectId,
        id: ThreadId.make("bitlocker-idle"),
        title: "BitLocker Baseline Audit",
        modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
        updatedAt: "2026-11-30T18:45:00.000Z",
        lastVisitedAt: "2026-11-30T19:00:00.000Z",
        runtime: null,
        latestRun: null,
      });
      const doneThread = makeThreadFixture({
        environmentId: REMOTE_ENV,
        projectId,
        id: ThreadId.make("bitlocker-done"),
        title: "BitLocker Script Updates",
        modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
        updatedAt: "2026-11-30T19:00:00.000Z",
        lastVisitedAt: "2026-11-30T18:50:00.000Z",
        runtime: null,
        latestRun: {
          runId: RunId.make("run-bitlocker-done"),
          status: "completed",
          requestedAt: "2026-11-30T18:55:00.000Z",
          startedAt: "2026-11-30T18:55:00.000Z",
          completedAt: "2026-11-30T18:58:00.000Z",
          assistantMessageId: null,
        },
        pullRequests: [
          {
            host: "github.com",
            repository: "uitgwilliams/UIT-Ninja-Bitlocker",
            number: 34,
            url: "https://github.com/uitgwilliams/UIT-Ninja-Bitlocker/pull/34",
            source: "manual",
            linkedAt: "2026-11-30T18:58:00.000Z",
            snapshot: null,
            stack: null,
          },
        ],
      });
      const workingThread = makeThreadFixture({
        environmentId: REMOTE_ENV,
        projectId,
        id: ThreadId.make("bitlocker-working"),
        title: "BitLocker Policy Rollout",
        modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
        updatedAt: "2026-11-30T19:05:00.000Z",
        runtime: {
          status: "running",
          activeRunId: null,
          providerInstanceId: CLAUDE_ID,
          providerName: "Claude",
          lastError: null,
          updatedAt: "2026-11-30T19:05:00.000Z",
        },
      });

      const folderRowProps = {
        variant,
        environmentLabel: "uit-gwserver",
        environmentMachine: "server",
        hideHostIcon: true,
        ...(folder === "General host"
          ? { nested: true, nestedHub: { kind: "general_thread" as const, depth: 2 } }
          : {}),
      } as const;
      const renderRows = (done: SidebarThreadSummary) => (
        <ul className={`flex ${widthClass} flex-col gap-px`}>
          <SidebarThreadRow {...makeRowProps(idleThread)} {...folderRowProps} />
          <SidebarThreadRow {...makeRowProps(done)} {...folderRowProps} />
          <SidebarThreadRow {...makeRowProps(workingThread)} {...folderRowProps} />
        </ul>
      );

      await using _viewport = await useDesktopViewport();
      await using screen = await render(renderRows(doneThread));

      const idleRow = screen.container.querySelector<HTMLElement>(
        `li[data-thread-item$=":${idleThread.id}"] [data-testid="sidebar-row-folder"]`,
      )!;
      const idleTitleLeft = screen
        .getByText(idleThread.title, { exact: true })
        .element()
        .getBoundingClientRect().left;

      for (const [thread, expectedLabel, icon, color] of [
        [doneThread, "Done", DONE_ICON, "text-success-foreground"],
        [workingThread, "Working", "svg.lucide-circle-dashed", "text-info-foreground"],
      ] as const) {
        const li = screen.container.querySelector<HTMLElement>(
          `li[data-thread-item$=":${thread.id}"]`,
        )!;
        const row = li.querySelector<HTMLElement>('[data-testid="sidebar-row-folder"]')!;
        expect(row).not.toHaveClass("opacity-50");
        const badges = row.querySelectorAll<HTMLElement>(
          `[role="img"][aria-label="${expectedLabel}"]`,
        );
        expect(badges).toHaveLength(1);
        const badge = badges[0]!;
        expect(badge).toHaveClass(color);
        expect(row.querySelectorAll(icon)).toHaveLength(1);
        expect(badge.querySelector(icon)).not.toBeNull();
        const title = screen.getByText(thread.title, { exact: true }).element();
        const badgeRect = badge.getBoundingClientRect();
        const titleRect = title.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();

        expect(badgeRect.width).toBeGreaterThan(0);
        expect(titleRect.width).toBeGreaterThan(0);
        expect(badgeRect.left).toBeGreaterThanOrEqual(titleRect.right);
        expect(rowRect.height).toBe(32);
        expect(titleRect.left).toBeCloseTo(idleTitleLeft, 0);
        expect(row.querySelector(".lucide-git-pull-request")).toBeNull();
        expect(row.querySelector(".min-w-7")).not.toBeNull();
        expect(Math.abs(centerY(badge) - centerY(title))).toBeLessThanOrEqual(4);
        expect(Math.abs(centerY(badge) - centerY(row))).toBeLessThanOrEqual(4);
        // No trailing vertical gap inside the li below the row.
        expect(li.getBoundingClientRect().bottom - rowRect.bottom).toBeLessThanOrEqual(1);
        // Right slot shows relative time rather than duplicating status text.
        expect(row.textContent).not.toContain(expectedLabel);
        expect(row.querySelector(".min-w-7")?.textContent).toBeTruthy();
      }
      expect(idleRow.querySelector('[role="img"]')).toBeNull();
      expect(idleRow.querySelector("svg.lucide-message-circle")).not.toBeNull();

      const unreadDoneTitleLeft = screen
        .getByText(doneThread.title, { exact: true })
        .element()
        .getBoundingClientRect().left;

      await screen.rerender(
        renderRows({
          ...doneThread,
          lastVisitedAt: "2026-11-30T19:01:00.000Z",
        }),
      );
      const readDoneRow = screen.container.querySelector<HTMLElement>(
        `li[data-thread-item$=":${doneThread.id}"] [data-testid="sidebar-row-folder"]`,
      )!;
      const readDoneBadge = readDoneRow.querySelector('[role="img"][aria-label="Done"]');
      expect(readDoneBadge).toBeNull();
      expect(readDoneRow.querySelector("svg.lucide-circle-check")).toBeNull();
      expect(readDoneRow).not.toHaveAccessibleName(/Done/);
      const readDoneTitleLeft = screen
        .getByText(doneThread.title, { exact: true })
        .element()
        .getBoundingClientRect().left;
      const workingTitleLeft = screen
        .getByText(workingThread.title, { exact: true })
        .element()
        .getBoundingClientRect().left;
      expect(readDoneTitleLeft).toBeCloseTo(unreadDoneTitleLeft, 0);
      expect(readDoneTitleLeft).toBeCloseTo(workingTitleLeft, 0);
    },
  );

  it("omits the viewed Done icon for unsuccessful runs and pending-sync folder rows, but keeps a viewed failed subagent Failed", async () => {
    const completedAt = "2026-11-30T18:58:00.000Z";
    const pendingThreadId = ThreadId.make("folder-pending-sync");
    const registry = AtomRegistry.make({
      initialValues: [[threadEnvironment.pendingSyncAtom(REMOTE_ENV), new Set([pendingThreadId])]],
    });
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const threads = (
      ["failed", "interrupted", "cancelled", "rolled_back", "completed"] as const
    ).map((status) =>
      makeThreadFixture({
        id: status === "completed" ? pendingThreadId : ThreadId.make(`folder-${status}`),
        environmentId: REMOTE_ENV,
        title: `Viewed ${status} run`,
        lastVisitedAt: "2026-11-30T19:00:00.000Z",
        latestRun: {
          runId: RunId.make(`run-folder-${status}`),
          status,
          requestedAt: "2026-11-30T18:55:00.000Z",
          startedAt: "2026-11-30T18:55:00.000Z",
          completedAt,
          assistantMessageId: null,
        },
        runtime:
          status === "failed"
            ? {
                status: "failed",
                activeRunId: null,
                providerInstanceId: CLAUDE_ID,
                providerName: "Claude",
                lastError: "Run failed",
                updatedAt: completedAt,
              }
            : null,
      }),
    );
    const failedSubagent = { ...threads[0]!, id: ThreadId.make("subagent-failed") };
    const unreadCachedFailedSubagent = {
      ...threads[0]!,
      id: ThreadId.make("subagent-failed-unread"),
      runtime: null,
      lastVisitedAt: "2026-11-30T18:50:00.000Z",
    };
    const failedSubagents = [failedSubagent, unreadCachedFailedSubagent];
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ul>
          {threads.map((thread, index) => (
            <Fragment key={thread.id}>
              <SidebarThreadRow {...makeRowProps(thread)} variant="folder" />
              {index === 0
                ? failedSubagents.map((subagent) => (
                    <SidebarThreadRow
                      key={subagent.id}
                      {...makeRowProps(subagent)}
                      variant="folder"
                      nested
                      nestedHub={{ kind: "subagent", depth: 1 }}
                      leadRelated
                    />
                  ))
                : null}
            </Fragment>
          ))}
        </ul>
      </RegistryContext.Provider>,
    );
    for (const subagent of failedSubagents) {
      const subagentRow = screen.container.querySelector(`li[data-thread-item$=":${subagent.id}"]`);
      expect(subagentRow?.querySelector('[role="img"][aria-label="Failed"]')).not.toBeNull();
      expect(subagentRow?.querySelector('[role="img"][aria-label="Done"]')).toBeNull();
      const subagentButton = subagentRow?.querySelector('[role="button"][aria-label]');
      expect(subagentButton).toHaveAccessibleName(/Failed/);
      expect(subagentButton).not.toHaveAccessibleName(/Done/);
    }

    for (const thread of threads) {
      const row = screen.container.querySelector(
        `li[data-thread-item$=":${thread.id}"] [data-testid="sidebar-row-folder"]`,
      );
      expect(row).toBeInTheDocument();
      expect(row?.querySelector("svg.lucide-circle")).toBeNull();
      expect(row?.querySelector('[role="img"][aria-label="Done"]')).toBeNull();
    }
    expect(screen.getByTestId("sidebar-row-folder").last().element()).toHaveAccessibleName(
      /Pending/,
    );
    expect(screen.getByTestId("sidebar-row-folder").first().element()).not.toHaveAccessibleName(
      /Failed/,
    );
  });

  it("keeps the dismiss label, tooltip, and title alignment on a woke project folder row", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(useOpenPrLink).mockReturnValue(() => false);
    stack.defer(() => vi.mocked(useOpenPrLink).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const projectId = ProjectId.make("project-woke-folder");
    const idleThread = makeThreadFixture({
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("folder-woke-idle"),
      title: "Idle folder child",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      updatedAt: "2026-11-30T18:50:00.000Z",
      lastVisitedAt: "2026-11-30T19:00:00.000Z",
    });
    const wokeThread = makeThreadFixture({
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("folder-woke-active"),
      title: "Woke folder child",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      updatedAt: "2026-11-30T19:00:00.000Z",
      lastVisitedAt: "2026-11-30T18:50:00.000Z",
    });
    const wokeAt = "2026-11-30T19:05:00.000Z";
    const wokeProps = makeRowProps(wokeThread);

    await using screen = await render(
      <TooltipProvider>
        <SharedTooltipProvider>
          <ul className="flex w-72 flex-col gap-px">
            <SidebarThreadRow
              {...makeRowProps(idleThread)}
              variant="folder"
              environmentLabel="uit-gwserver"
              environmentMachine="server"
              hideHostIcon
            />
            <SidebarThreadRow
              {...wokeProps}
              variant="folder"
              wokeAt={wokeAt}
              environmentLabel="uit-gwserver"
              environmentMachine="server"
              hideHostIcon
            />
          </ul>
        </SharedTooltipProvider>
      </TooltipProvider>,
    );

    const wokeRow = screen.container.querySelector<HTMLElement>(
      `li[data-thread-item$=":${wokeThread.id}"] [data-testid="sidebar-row-folder"]`,
    )!;
    expect(wokeRow).not.toHaveClass("opacity-50");
    const dismissButton = wokeRow.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss Woke notification"]',
    );
    expect(dismissButton).not.toBeNull();
    expect(wokeRow.querySelector('button[aria-label="Woke"]')).toBeNull();

    const idleTitleLeft = screen
      .getByText(idleThread.title, { exact: true })
      .element()
      .getBoundingClientRect().left;
    const wokeTitleLeft = screen
      .getByText(wokeThread.title, { exact: true })
      .element()
      .getBoundingClientRect().left;
    expect(wokeTitleLeft).toBeCloseTo(idleTitleLeft, 0);
    expect(dismissButton!.getBoundingClientRect().left).toBeGreaterThan(wokeTitleLeft);

    await userEvent.hover(dismissButton!);
    await expect
      .element(page.getByText("Dismiss Woke notification", { exact: true }))
      .toBeVisible();

    await userEvent.click(dismissButton!);
    expect(wokeProps.onAcknowledgeWoke).toHaveBeenCalledWith(
      scopeThreadRef(REMOTE_ENV, wokeThread.id),
      wokeAt,
    );
    expect(wokeProps.onThreadClick).not.toHaveBeenCalled();
  });

  it("hides laptop host icons on folder rows while keeping the host label in the tooltip", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(useOpenPrLink).mockReturnValue(() => false);
    stack.defer(() => vi.mocked(useOpenPrLink).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

    const projectId = ProjectId.make("project-host-dedupe");
    const hiddenHostThread = makeThreadFixture({
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("folder-hide-host"),
      title: "Single-host folder child",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      updatedAt: "2026-11-30T19:00:00.000Z",
    });
    const visibleHostThread = makeThreadFixture({
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("folder-show-host"),
      title: "Multi-host folder child",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      updatedAt: "2026-11-30T19:00:00.000Z",
    });

    await using screen = await render(
      <TooltipProvider>
        <SharedTooltipProvider>
          <ul className="w-72">
            <SidebarThreadRow
              {...makeRowProps(hiddenHostThread)}
              variant="folder"
              environmentLabel="uit-gwmbp"
              environmentMachine="laptop"
              hideHostIcon
            />
            <SidebarThreadRow
              {...makeRowProps(visibleHostThread)}
              variant="folder"
              environmentLabel="uit-gwmbp"
              environmentMachine="laptop"
            />
          </ul>
        </SharedTooltipProvider>
      </TooltipProvider>,
    );

    const hiddenRow = screen.container.querySelector<HTMLElement>(
      `[data-thread-item$=":${hiddenHostThread.id}"] [data-sidebar-row]`,
    )!;
    const visibleRow = screen.container.querySelector<HTMLElement>(
      `[data-thread-item$=":${visibleHostThread.id}"] [data-sidebar-row]`,
    )!;

    expect(hiddenRow.querySelector('[role="img"][aria-label="uit-gwmbp"]')).toBeNull();
    expect(visibleRow.querySelector('[role="img"][aria-label="uit-gwmbp"]')).toBeNull();

    await userEvent.hover(hiddenRow);
    await expect.element(page.getByText("uit-gwmbp", { exact: true })).toBeVisible();
  });
});

describe("SidebarThreadRow pin controls", () => {
  it("renders no pin or unpin button on hovered pinned and unpinned rows with operate scope and keeps title x-offset aligned", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(useOpenPrLink).mockReturnValue(() => false);
    stack.defer(() => vi.mocked(useOpenPrLink).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    stack.defer(() => vi.mocked(useEnvironmentScope).mockRestore());
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    stack.defer(() => vi.mocked(readEnvironmentScope).mockRestore());
    vi.mocked(useEnvironmentScopeDenied).mockReturnValue(false);
    stack.defer(() => vi.mocked(useEnvironmentScopeDenied).mockRestore());

    const projectId = ProjectId.make("project-no-pin-buttons");
    const makeRowThread = (id: string, title: string, pinnedAt: string | null) =>
      makeThreadFixture({
        environmentId: LOCAL_ENV,
        projectId,
        id: ThreadId.make(id),
        title,
        pinnedAt,
        modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
        updatedAt: "2026-11-30T19:00:00.000Z",
        lastVisitedAt: "2026-11-30T19:05:00.000Z",
      });

    const unpinnedCard = makeRowThread("card-unpinned", "Unpinned card thread", null);
    const transitioning = makeRowThread(
      "card-pinned",
      "Pinned card thread",
      "2026-11-30T19:00:00.000Z",
    );
    const transitioningWorking = {
      ...makeRowThread("card-pinned-working", "Pinned working card", "2026-11-30T19:00:00.000Z"),
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: CLAUDE_ID,
        providerName: "Claude",
        lastError: null,
        updatedAt: "2026-11-30T19:05:00.000Z",
      },
    };
    const unpinnedSlim = makeRowThread("slim-unpinned", "Unpinned slim thread", null);
    const pinnedSlim = makeRowThread(
      "slim-pinned",
      "Pinned slim thread",
      "2026-11-30T19:00:00.000Z",
    );
    const unpinnedFolder = makeRowThread("folder-unpinned", "Unpinned folder thread", null);
    const pinnedFolder = makeRowThread(
      "folder-pinned",
      "Pinned folder thread",
      "2026-11-30T19:00:00.000Z",
    );
    const unpinnedPm = makeRowThread("pm-unpinned", "Unpinned PM", null);
    const pinnedPm = makeRowThread("pm-pinned", "Pinned PM", "2026-11-30T19:00:00.000Z");

    await using screen = await render(
      <TooltipProvider>
        <SharedTooltipProvider>
          <ul className="flex w-72 flex-col gap-px">
            <SidebarThreadRow
              {...makeRowProps(unpinnedCard)}
              variant="card"
              layout={DEFAULT_THREAD_CARD_LAYOUT}
              isActive
              isPinned={false}
            />
            <SidebarThreadRow
              {...makeRowProps(transitioning)}
              variant="slim"
              layout={DEFAULT_THREAD_CARD_LAYOUT}
              isActive
              isPinned
            />
            <SidebarThreadRow
              {...makeRowProps(transitioningWorking)}
              variant="slim"
              layout={DEFAULT_THREAD_CARD_LAYOUT}
              isPinned
            />
            <SidebarThreadRow {...makeRowProps(unpinnedSlim)} variant="slim" isPinned={false} />
            <SidebarThreadRow {...makeRowProps(pinnedSlim)} variant="slim" isPinned />
            <SidebarThreadRow {...makeRowProps(unpinnedFolder)} variant="folder" isPinned={false} />
            <SidebarThreadRow {...makeRowProps(pinnedFolder)} variant="folder" isPinned />
            <SidebarThreadRow
              {...makeRowProps(unpinnedPm)}
              isPinned={false}
              leadDetails={makeLeadDetails()}
              leadRelated
            />
            <SidebarThreadRow
              {...makeRowProps(pinnedPm)}
              isPinned
              leadDetails={makeLeadDetails()}
              leadRelated
            />
          </ul>
        </SharedTooltipProvider>
      </TooltipProvider>,
    );

    const cases = [
      { id: unpinnedCard.id, visibleTitle: unpinnedCard.title },
      { id: transitioning.id, visibleTitle: transitioning.title },
      { id: transitioningWorking.id, visibleTitle: transitioningWorking.title },
      { id: unpinnedSlim.id, visibleTitle: unpinnedSlim.title },
      { id: pinnedSlim.id, visibleTitle: pinnedSlim.title },
      { id: unpinnedFolder.id, visibleTitle: unpinnedFolder.title },
      { id: pinnedFolder.id, visibleTitle: pinnedFolder.title },
      { id: unpinnedPm.id, visibleTitle: "Unpinned" },
      { id: pinnedPm.id, visibleTitle: "Pinned" },
    ] as const;

    const assertNoPinButtons = (row: HTMLElement) => {
      expect(row.querySelector('button[aria-label="Pin thread"]')).toBeNull();
      expect(row.querySelector('button[aria-label="Unpin thread"]')).toBeNull();
      const pinButtons = [...row.querySelectorAll("button")].filter((button) =>
        /\b(un)?pin\b/i.test(button.getAttribute("aria-label") ?? ""),
      );
      expect(pinButtons).toHaveLength(0);
    };

    const titleLeftById = new Map<ThreadId, number>();
    for (const { id, visibleTitle } of cases) {
      const row = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$=":${id}"] [data-sidebar-row]`,
      )!;
      const titleEl = screen.getByText(visibleTitle, { exact: true }).element();

      assertNoPinButtons(row);
      const beforeLeft = titleEl.getBoundingClientRect().left;

      await userEvent.hover(row, { position: { x: 10, y: 5 } });

      assertNoPinButtons(row);
      const afterLeft = titleEl.getBoundingClientRect().left;
      expect(Math.abs(afterLeft - beforeLeft)).toBeLessThanOrEqual(0.5);
      titleLeftById.set(id, afterLeft);
      await userEvent.unhover(row);
    }

    // The leading status slot keeps the title aligned across transitioning rows.
    expect(
      Math.abs(titleLeftById.get(transitioning.id)! - titleLeftById.get(transitioningWorking.id)!),
    ).toBeLessThanOrEqual(0.5);

    // Pinned and unpinned PM rows keep identical title alignment.
    expect(
      Math.abs(titleLeftById.get(pinnedPm.id)! - titleLeftById.get(unpinnedPm.id)!),
    ).toBeLessThanOrEqual(0.5);
  });

  const HIDDEN_PROJECT_ICON_CARD_LAYOUT = resolveSidebarRowLayout({
    top: ["title", "spacer", "time"],
    middle: ["projectName"],
    bottom: [
      "environment:wide",
      "spacer",
      "terminals",
      "subagents",
      "pullRequest",
      "issues",
      "agents",
    ],
    hidden: ["projectIcon", "branch:wide"],
  });

  const alignmentMatrix = (["shown", "hidden", "no-project"] as const).flatMap((projectIcon) =>
    (["idle", "running"] as const).flatMap((status) =>
      (["ordinary", "pm"] as const).map((rowKind) => ({
        projectIcon,
        status,
        rowKind,
      })),
    ),
  );

  it.each(alignmentMatrix)(
    "keeps the $rowKind title in place on hover with projectIcon=$projectIcon and status=$status",
    async ({ projectIcon, status, rowKind }) => {
      using stack = new DisposableStack();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      stack.defer(() => style.remove());

      vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
      stack.defer(() => vi.mocked(useNowMinute).mockRestore());
      vi.mocked(useOpenPrLink).mockReturnValue(() => false);
      stack.defer(() => vi.mocked(useOpenPrLink).mockRestore());
      vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
      stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      stack.defer(() => vi.mocked(useEnvironmentScope).mockRestore());
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      stack.defer(() => vi.mocked(readEnvironmentScope).mockRestore());
      vi.mocked(useEnvironmentScopeDenied).mockReturnValue(false);
      stack.defer(() => vi.mocked(useEnvironmentScopeDenied).mockRestore());

      const projectId = ProjectId.make(`project-align-${projectIcon}-${status}-${rowKind}`);
      const makeThread = (id: string, title: string, pinnedAt: string | null) =>
        makeThreadFixture({
          environmentId: LOCAL_ENV,
          projectId,
          id: ThreadId.make(id),
          title,
          pinnedAt,
          modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
          updatedAt: "2026-11-30T19:00:00.000Z",
          lastVisitedAt: "2026-11-30T19:05:00.000Z",
          runtime:
            status === "running"
              ? {
                  status: "running",
                  activeRunId: null,
                  providerInstanceId: CLAUDE_ID,
                  providerName: "Claude",
                  lastError: null,
                  updatedAt: "2026-11-30T19:05:00.000Z",
                }
              : null,
        });

      const unpinnedTitle = rowKind === "pm" ? "Unpinned PM" : "Unpinned matrix thread";
      const pinnedTitle = rowKind === "pm" ? "Pinned PM" : "Pinned matrix thread";
      const unpinnedVisibleTitle = rowKind === "pm" ? "Unpinned" : unpinnedTitle;
      const pinnedVisibleTitle = rowKind === "pm" ? "Pinned" : pinnedTitle;

      const unpinnedThread = makeThread("align-unpinned", unpinnedTitle, null);
      const pinnedThread = makeThread("align-pinned", pinnedTitle, "2026-11-30T19:00:00.000Z");

      const layout =
        projectIcon === "hidden" ? HIDDEN_PROJECT_ICON_CARD_LAYOUT : DEFAULT_THREAD_CARD_LAYOUT;
      const buildProps = (thread: SidebarThreadSummary, isPinned: boolean) => {
        const base = makeRowProps(thread);
        return {
          ...base,
          variant: isPinned && rowKind === "ordinary" ? ("slim" as const) : ("card" as const),
          layout,
          isPinned,
          isActive: true,
          project: projectIcon === "no-project" ? null : base.project,
          projectDisplayName: projectIcon === "no-project" ? null : base.projectDisplayName,
          ...(rowKind === "pm" ? { leadDetails: makeLeadDetails(), leadRelated: true } : {}),
        };
      };

      await using screen = await render(
        <TooltipProvider>
          <SharedTooltipProvider>
            <ul className="flex w-72 flex-col gap-px">
              <SidebarThreadRow {...buildProps(unpinnedThread, false)} />
              <SidebarThreadRow {...buildProps(pinnedThread, true)} />
            </ul>
          </SharedTooltipProvider>
        </TooltipProvider>,
      );

      const unpinnedRow = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$=":${unpinnedThread.id}"] [data-sidebar-row]`,
      )!;
      const pinnedRow = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$=":${pinnedThread.id}"] [data-sidebar-row]`,
      )!;
      const unpinnedTitleEl = screen.getByText(unpinnedVisibleTitle, { exact: true }).element();
      const pinnedTitleEl = screen.getByText(pinnedVisibleTitle, { exact: true }).element();

      const unpinnedLeft = unpinnedTitleEl.getBoundingClientRect().left;
      const pinnedLeft = pinnedTitleEl.getBoundingClientRect().left;
      if (rowKind === "pm") expect(Math.abs(pinnedLeft - unpinnedLeft)).toBeLessThanOrEqual(0.5);

      if (rowKind === "ordinary" && status === "running") {
        const statusBadge = pinnedRow.querySelector<HTMLElement>(
          '[role="img"][aria-label="Working"]',
        );
        expect(statusBadge).not.toBeNull();
        const badgeRect = statusBadge!.getBoundingClientRect();
        const titleRect = pinnedTitleEl.getBoundingClientRect();
        expect(badgeRect.width).toBeGreaterThan(0);
        expect(badgeRect.left).toBeGreaterThanOrEqual(titleRect.right - 0.5);
      }

      for (const [row, titleEl, initialLeft] of [
        [unpinnedRow, unpinnedTitleEl, unpinnedLeft],
        [pinnedRow, pinnedTitleEl, pinnedLeft],
      ] as const) {
        await userEvent.hover(row);
        expect(row.querySelector('button[aria-label="Pin thread"]')).toBeNull();
        expect(row.querySelector('button[aria-label="Unpin thread"]')).toBeNull();
        expect(Math.abs(titleEl.getBoundingClientRect().left - initialLeft)).toBeLessThanOrEqual(
          0.5,
        );
        await userEvent.unhover(row);
      }
    },
  );
});

describe("SidebarThreadRow host icon placement and default host", () => {
  it.each([
    { name: "card", variant: "card" as const, isPinned: false },
    { name: "transitioning", variant: "slim" as const, isPinned: true },
    { name: "folder", variant: "folder" as const, isPinned: false },
    { name: "slim", variant: "slim" as const, isPinned: false },
  ])(
    "omits host icon on default host and places off-default host icon inline before the title for $name rows while keeping host in hover tooltip",
    async ({ variant, isPinned }) => {
      using stack = new DisposableStack();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      stack.defer(() => style.remove());

      const previousSettings = getClientSettings();
      stack.defer(() => __setClientSettingsForTests(previousSettings));
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        defaultEnvironmentId: null,
      });

      vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
      stack.defer(() => vi.mocked(useNowMinute).mockRestore());
      vi.mocked(useOpenPrLink).mockReturnValue(() => false);
      stack.defer(() => vi.mocked(useOpenPrLink).mockRestore());
      vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
      stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());

      const projectId = ProjectId.make("project-host-icons");
      const defaultThread = makeThreadFixture({
        environmentId: LOCAL_ENV,
        projectId,
        id: ThreadId.make(`default-${variant}-${isPinned ? "pin" : "unpin"}`),
        title: "Default host thread",
        pinnedAt: isPinned ? "2026-11-30T19:00:00.000Z" : null,
        updatedAt: "2026-11-30T19:00:00.000Z",
        modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      });
      const remoteThread = makeThreadFixture({
        environmentId: REMOTE_ENV,
        projectId,
        id: ThreadId.make(`remote-${variant}-${isPinned ? "pin" : "unpin"}`),
        title: "Remote host thread",
        pinnedAt: isPinned ? "2026-11-30T19:00:00.000Z" : null,
        updatedAt: "2026-11-30T19:00:00.000Z",
        modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
      });

      await using screen = await render(
        <TooltipProvider>
          <SharedTooltipProvider>
            <ul className="flex w-72 flex-col gap-px">
              <SidebarThreadRow
                {...makeRowProps(defaultThread)}
                variant={variant}
                layout={DEFAULT_THREAD_CARD_LAYOUT}
                isPinned={isPinned}
                environmentLabel="uit-gwserver"
                environmentMachine="server"
              />
              <SidebarThreadRow
                {...makeRowProps(remoteThread)}
                variant={variant}
                layout={DEFAULT_THREAD_CARD_LAYOUT}
                isPinned={isPinned}
                environmentLabel="uit-gwmbp"
                environmentMachine="desktop"
              />
            </ul>
          </SharedTooltipProvider>
        </TooltipProvider>,
      );

      const defaultRow = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$=":${defaultThread.id}"] [data-sidebar-row]`,
      )!;
      const remoteRow = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$=":${remoteThread.id}"] [data-sidebar-row]`,
      )!;
      expect(defaultRow.querySelector('[role="img"][aria-label="uit-gwserver"]')).toBeNull();

      const remoteHostIcon = remoteRow.querySelector<HTMLElement>(
        '[role="img"][aria-label="uit-gwmbp"]',
      )!;
      expect(remoteHostIcon).not.toBeNull();
      const remoteTitle = screen.getByText("Remote host thread", { exact: true }).element();
      expect(remoteHostIcon.getBoundingClientRect().right).toBeLessThanOrEqual(
        remoteTitle.getBoundingClientRect().left + 1,
      );
      expect(Math.abs(centerY(remoteHostIcon) - centerY(remoteTitle))).toBeLessThanOrEqual(4);

      await userEvent.hover(defaultRow);
      await expect.element(page.getByText("uit-gwserver", { exact: true })).toBeVisible();
    },
  );

  it("respects the configured defaultEnvironmentId setting when hiding host icons", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      defaultEnvironmentId: REMOTE_ENV,
    });

    vi.mocked(useNowMinute).mockReturnValue(NOW_MINUTE);
    stack.defer(() => vi.mocked(useNowMinute).mockRestore());
    vi.mocked(useOpenPrLink).mockReturnValue(() => false);
    stack.defer(() => vi.mocked(useOpenPrLink).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(LOCAL_ENV);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: LOCAL_ENV, label: "uit-gwserver" },
      { environmentId: REMOTE_ENV, label: "uit-gwmbp" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());

    const projectId = ProjectId.make("project-custom-default");
    const serverThread = makeThreadFixture({
      environmentId: LOCAL_ENV,
      projectId,
      id: ThreadId.make("server-thread"),
      title: "Server thread",
      updatedAt: "2026-11-30T19:00:00.000Z",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
    });
    const macThread = makeThreadFixture({
      environmentId: REMOTE_ENV,
      projectId,
      id: ThreadId.make("mac-thread"),
      title: "MacBook thread",
      updatedAt: "2026-11-30T19:00:00.000Z",
      modelSelection: { instanceId: CLAUDE_ID, model: "claude-opus-4-6" },
    });

    await using screen = await render(
      <TooltipProvider>
        <SharedTooltipProvider>
          <ul className="flex w-72 flex-col gap-px">
            <SidebarThreadRow
              {...makeRowProps(serverThread)}
              variant="folder"
              environmentLabel="uit-gwserver"
              environmentMachine="server"
            />
            <SidebarThreadRow
              {...makeRowProps(macThread)}
              variant="folder"
              environmentLabel="uit-gwmbp"
              environmentMachine="desktop"
            />
          </ul>
        </SharedTooltipProvider>
      </TooltipProvider>,
    );

    const serverRow = screen.container.querySelector<HTMLElement>(
      `[data-thread-item$=":${serverThread.id}"] [data-sidebar-row]`,
    )!;
    const macRow = screen.container.querySelector<HTMLElement>(
      `[data-thread-item$=":${macThread.id}"] [data-sidebar-row]`,
    )!;
    expect(macRow.querySelector('[role="img"][aria-label="uit-gwmbp"]')).toBeNull();
    expect(serverRow.querySelector('[role="img"][aria-label="uit-gwserver"]')).toBeNull();
  });
});

it("acknowledges a PM's child request on open and restarts for a new request", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const lead = makeThreadFixture({ id: ThreadId.make("attention-lead"), title: "Attention PM" });
  const standalone = {
    ...makeThreadFixture({ id: ThreadId.make("attention-standalone"), title: "Standalone input" }),
    hasPendingApprovals: true,
  };
  const child = {
    ...makeThreadFixture({ id: ThreadId.make("attention-child"), title: "Nested input" }),
    hasPendingUserInput: true,
    pendingUserInputAt: "2026-11-30T19:00:00.000Z",
  };
  const renderRows = (viewing: "pm" | "child" | null, questionAt: string) => {
    const childSignatures = sidebarInputSignatures({ ...child, pendingUserInputAt: questionAt });
    return (
      <TooltipProvider>
        <SharedTooltipProvider>
          <ul>
            <SidebarThreadRow
              {...makeRowProps(lead)}
              isActive={viewing === "pm"}
              isRouteThread={viewing === "pm"}
              leadDetails={{
                ...makeLeadDetails(),
                inputSignatures: childSignatures,
                viewedChildSignatures: viewing === "child" ? childSignatures : [],
              }}
            />
            <SidebarThreadRow
              {...makeRowProps(child)}
              variant="folder"
              nested
              isRouteThread={viewing === "child"}
            />
            <SidebarThreadRow {...makeRowProps(standalone)} />
          </ul>
        </SharedTooltipProvider>
      </TooltipProvider>
    );
  };
  const first = "2026-11-30T19:00:00.000Z";
  const second = "2026-11-30T19:01:00.000Z";
  await using screen = await render(renderRows(null, first));
  const pm = screen.getByRole("button", { name: /Attention PM/ });
  const standaloneRow = screen.getByRole("button", { name: /Standalone input/ });
  const childRow = screen.getByRole("button", { name: /Nested input/ });
  await expect.element(pm).toHaveAttribute("data-input-flash", "true");
  await expect.element(standaloneRow).toHaveAttribute("data-input-flash", "true");
  await expect.element(childRow).not.toHaveAttribute("data-input-flash");

  await screen.rerender(renderRows("pm", first));
  await expect.element(pm).not.toHaveAttribute("data-input-flash");
  await expect.element(pm).toHaveAttribute("data-lead-attention", "true");
  await expect.element(pm).toHaveClass("sidebar-row-attention-selected");
  const themeRoot = document.documentElement;
  const wasDark = themeRoot.classList.contains("dark");
  stack.defer(() => themeRoot.classList.toggle("dark", wasDark));
  themeRoot.classList.remove("dark");
  const light = getComputedStyle(pm.element()).backgroundImage;
  themeRoot.classList.add("dark");
  const dark = getComputedStyle(pm.element()).backgroundImage;
  expect(light).toContain("linear-gradient");
  expect(dark).toContain("linear-gradient");
  expect(dark).not.toBe(light);
  themeRoot.classList.toggle("dark", wasDark);
  await screen.rerender(renderRows(null, first));
  await expect.element(pm).not.toHaveAttribute("data-input-flash");
  await screen.rerender(renderRows(null, second));
  await expect.element(pm).toHaveAttribute("data-input-flash", "true");

  await screen.rerender(renderRows("child", second));
  await expect.element(pm).not.toHaveAttribute("data-input-flash");
  await expect.element(pm).toHaveAttribute("data-lead-attention", "true");
  await screen.rerender(renderRows(null, second));
  await expect.element(pm).not.toHaveAttribute("data-input-flash");
  await screen.rerender(renderRows(null, "2026-11-30T19:02:00.000Z"));
  await expect.element(pm).toHaveAttribute("data-input-flash", "true");

  const session = cdp();
  try {
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    expect(getComputedStyle(pm.element(), "::after").animationName).toBe("sidebar-input-pulse");
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    expect(getComputedStyle(pm.element(), "::after").animationName).toBe("none");
    expect(getComputedStyle(pm.element()).backgroundImage).toContain("linear-gradient");
  } finally {
    await session.send("Emulation.setEmulatedMedia", { features: [] });
  }
});

it("flashes a General folder thread again after a viewed guest request clears", async () => {
  const thread = makeThreadFixture({ id: ThreadId.make("general-guest"), title: "General guest" });
  const row = (pendingGuestMessageCount: number, viewing = false) => (
    <TooltipProvider>
      <SharedTooltipProvider>
        <ul>
          <SidebarThreadRow
            {...makeRowProps({ ...thread, pendingGuestMessageCount })}
            variant="folder"
            nested
            nestedHub={{ kind: "general_thread", depth: 2 }}
            isActive={viewing}
            isRouteThread={viewing}
          />
        </ul>
      </SharedTooltipProvider>
    </TooltipProvider>
  );
  await using screen = await render(row(1));
  const guest = screen.getByRole("button", { name: /General guest/ });
  await expect.element(guest).toHaveAttribute("data-input-flash", "true");
  await expect.element(guest).toHaveClass("sidebar-row-attention");
  await screen.rerender(row(1, true));
  await expect.element(guest).not.toHaveAttribute("data-input-flash");
  await expect.element(guest).toHaveClass("sidebar-row-attention-selected");
  await screen.rerender(row(1));
  await expect.element(guest).not.toHaveAttribute("data-input-flash");
  await screen.rerender(row(0));
  await expect.element(guest).not.toHaveClass("sidebar-row-attention");
  await screen.rerender(row(1));
  await expect.element(guest).toHaveAttribute("data-input-flash", "true");
});

it("hides a PM-folder thread's own working status while expanded with subagents", async () => {
  const workingThread = makeThreadFixture({
    id: ThreadId.make("pm-folder-parent"),
    title: "PM folder parent",
    runtime: {
      status: "running",
      activeRunId: null,
      providerInstanceId: CLAUDE_ID,
      providerName: "Claude",
      lastError: null,
      updatedAt: "2026-11-30T19:00:00.000Z",
    },
  });
  const renderRow = (expandedWithVisibleSubagents: boolean) => (
    <TooltipProvider>
      <SharedTooltipProvider>
        <ul>
          <SidebarThreadRow
            {...makeRowProps(workingThread)}
            variant="folder"
            nested
            nestedHub={{
              kind: "project_thread",
              depth: 1,
              expandedWithVisibleSubagents,
            }}
            leadRelated
            hideHostIcon
          />
        </ul>
      </SharedTooltipProvider>
    </TooltipProvider>
  );

  await using screen = await render(renderRow(false));
  expect(screen.container.querySelector('[role="img"][aria-label="Working"]')).not.toBeNull();

  await screen.rerender(renderRow(true));
  expect(screen.container.querySelector('[role="img"][aria-label="Working"]')).toBeNull();
});
