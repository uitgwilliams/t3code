import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  MessageCircleIcon,
} from "lucide-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import appCss from "../../index.css?inline";
import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { makeThreadFixture } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { TooltipProvider } from "../ui/tooltip";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "./sidebarRowLayout";
import { SidebarThreadRow, type SidebarProviderEntry } from "./SidebarThreadRow";

vi.mock("../../hooks/useNowMinute", { spy: true });
vi.mock("../../state/environments", { spy: true });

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
    settlementSupported: true,
    snoozeSupported: true,
    pinningSupported: true,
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
    environmentMachine: "laptop" as const,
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
    onPin: vi.fn(),
    onUnpin: vi.fn(),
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

function makeLeadDetails() {
  return {
    expanded: false,
    onToggle: vi.fn(),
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

describe("SidebarThreadRow PM lead single-line layout", () => {
  it("renders a single-line PM row matching single-line thread height with corner provider badge, no duplicate provider icon, all summary counts, no subtitle line, and project in hover tooltip", async () => {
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
              leadDetails={makeLeadDetails()}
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

    expect(title.className).toContain("font-semibold");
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

    // All elements sit on a single horizontal line in the approved left-to-right order.
    const rowMidY = centerY(idleRow);
    for (const element of [chevron, leadMarker, title, summary, hostIcon, age]) {
      expect(Math.abs(centerY(element) - rowMidY)).toBeLessThanOrEqual(4);
    }
    expect(chevron.getBoundingClientRect().right).toBeLessThanOrEqual(
      leadMarker.getBoundingClientRect().left + 1,
    );
    expect(leadMarker.getBoundingClientRect().right).toBeLessThanOrEqual(
      title.getBoundingClientRect().left + 1,
    );
    expect(title.getBoundingClientRect().right).toBeLessThanOrEqual(
      summary.getBoundingClientRect().left + 1,
    );
    expect(summary.getBoundingClientRect().right).toBeLessThanOrEqual(
      hostIcon.getBoundingClientRect().left + 1,
    );
    expect(hostIcon.getBoundingClientRect().right).toBeLessThanOrEqual(
      age.getBoundingClientRect().left + 1,
    );

    // Project subtitle moved to the hover tooltip.
    await userEvent.hover(idleRow);
    await expect.element(page.getByText("t3code", { exact: true })).toBeVisible();
  });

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
});
