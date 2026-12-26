import { useState } from "react";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import appCss from "../../index.css?inline";
import { makeThreadFixture } from "../../test-fixtures";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { TooltipProvider } from "../ui/tooltip";
import { LeadMissingBadge, SidebarLeadGroup } from "./SidebarLeadGroup";
import {
  type LeadThread,
  planSidebarLeadGroups,
  projectLeadThreadKey,
  visibleLeadHub,
} from "./projectLead.logic";

const NOW = "2026-11-30T19:00:00.000Z";

it("shows rank-first capped rows (3), hides header counts on expand, shows hidden live rings on Show more, and omits project-thread count", async () => {
  const lead = makeThreadFixture({ id: ThreadId.make("test-lead-group"), title: "G3 PM" });
  const leadRowKey = projectLeadThreadKey(lead);
  const runningRuntime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: lead.modelSelection.instanceId,
    providerName: "Claude",
    lastError: null,
    updatedAt: NOW,
  };
  const workingWorker = makeThreadFixture({
    id: ThreadId.make("test-worker-working"),
    title: "Open worker",
    delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
    updatedAt: NOW,
    runtime: runningRuntime,
  });
  const secondWorkingWorker = makeThreadFixture({
    id: ThreadId.make("test-worker-working-2"),
    title: "Second working worker",
    delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
    updatedAt: "2026-11-30T18:50:00.000Z",
    runtime: runningRuntime,
  });
  const needsInputWorker = makeThreadFixture({
    id: ThreadId.make("test-worker-needs-input"),
    title: "Needs input worker",
    delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
    hasPendingUserInput: true,
    updatedAt: "2026-11-30T18:30:00.000Z",
  });
  const waitingWorker = makeThreadFixture({
    id: ThreadId.make("test-worker-waiting"),
    title: "Waiting worker",
    delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
    runtime: {
      status: "idle" as const,
      activeRunId: null,
      providerInstanceId: lead.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: "2026-11-30T18:20:00.000Z",
    },
    updatedAt: "2026-11-30T18:20:00.000Z",
  });
  const finishedWorker = makeThreadFixture({
    id: ThreadId.make("test-worker-done"),
    title: "Finished worker",
    latestRun: success,
    delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
    runtime: null,
    updatedAt: "2026-11-30T18:58:00.000Z",
  });
  const projectThreads = Array.from({ length: 3 }, (_, index) =>
    makeThreadFixture({
      id: ThreadId.make(`test-proj-thread-${index}`),
      title: `Project thread ${index}`,
      runtime: index === 0 ? runningRuntime : null,
      updatedAt: `2026-11-30T18:${String(40 - index).padStart(2, "0")}:00.000Z`,
    }),
  );

  const project = {
    id: lead.projectId,
    environmentId: lead.environmentId,
    title: "t3code",
    workspaceRoot: "/tmp/t3code",
    defaultModelSelection: lead.modelSelection,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    leadThreadId: lead.id,
  };
  const group = planSidebarLeadGroups({
    configuredProjects: [project],
    threads: [
      lead,
      workingWorker,
      secondWorkingWorker,
      needsInputWorker,
      waitingWorker,
      finishedWorker,
      ...projectThreads,
    ],
    renderedThreads: [lead],
    now: NOW,
    folderMode: true,
  }).byLead.get(leadRowKey)!;

  function Group() {
    const [expanded, setExpanded] = useState(false);
    const [showAll, setShowAll] = useState(false);
    return (
      <TooltipProvider>
        <SharedTooltipProvider>
          <ul>
            <SidebarLeadGroup
              lead={lead}
              leadRowKey={leadRowKey}
              display={{
                expanded,
                ...visibleLeadHub(group, {
                  currentThreadKey: projectLeadThreadKey(workingWorker),
                  expanded,
                  showAll,
                  now: NOW,
                }),
              }}
              onToggle={() => setExpanded(!expanded)}
              onToggleShowAll={() => setShowAll(!showAll)}
              renderLead={({ toggle, summary }) => (
                <li>
                  {toggle}
                  <span>{lead.title}</span>
                  {summary}
                </li>
              )}
              renderSubagent={(node) => (
                <li>
                  <span>{node.thread.title}</span>
                </li>
              )}
              renderProjectThread={(item) => (
                <li>
                  <span>{item.thread.title}</span>
                </li>
              )}
            />
          </ul>
        </SharedTooltipProvider>
      </TooltipProvider>
    );
  }
  await using screen = await render(<Group />);
  await expect.element(screen.getByText("Open worker")).toBeVisible();
  await expect.element(screen.getByText("Needs input worker")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Project thread 0")).not.toBeInTheDocument();

  // Collapsed header: 1 needs input, 3 working (2 subagents + 1 working project thread), 1 waiting, 1 done; no project-thread count.
  for (const label of ["1 needs input", "3 working", "1 waiting", "1 done"]) {
    const summary = screen.getByRole("img", { name: label });
    await expect.element(summary).toBeVisible();
    expect(summary.element().textContent).toBe("");
  }
  expect(
    screen.getByRole("img", { name: "3 working" }).element().querySelectorAll("svg"),
  ).toHaveLength(3);
  const waitingSummary = screen.getByRole("img", { name: "1 waiting" });
  const waitingIconClass =
    waitingSummary.element().querySelector("svg")?.getAttribute("class") ?? "";
  expect(waitingIconClass).toContain("lucide-circle-dot-dashed");
  await expect
    .element(screen.getByRole("img", { name: /project threads?/i }))
    .not.toBeInTheDocument();

  const toggle = screen.getByRole("button", { name: "Toggle project lead group" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");

  // Expanding hides header aggregate counts (#32) and shows top 3 rank-first rows (#21/#23),
  // placing needs-input ahead of working so it is never hidden behind "Show more".
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByTestId("sidebar-lead-summary")).not.toBeInTheDocument();
  expect(
    screen
      .getByRole("listitem")
      .elements()
      .slice(1, -1)
      .map((row) => row.textContent),
  ).toEqual(["Needs input worker", "Open worker", "Second working worker"]);
  await expect.element(screen.getByText("Project thread 0")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Finished worker")).not.toBeInTheDocument();

  // "Show 5 more" row displays the combined live ring (1 working, 1 waiting) plus the hidden done check.
  // The button exposes counts via one persistent aria-describedby target both while closed and open.
  const moreButton = screen.getByRole("button", { name: "Show 5 more", exact: true });
  await expect.element(moreButton).toBeVisible();
  expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  await expect.element(moreButton).toHaveAccessibleDescription("1 working, 1 waiting, 1 done");
  expect(
    (moreButton.element().getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean),
  ).toHaveLength(1);
  const moreRings = screen.getByTestId("sidebar-lead-more-rings");
  await expect.element(moreRings).toBeVisible();
  expect(moreRings.element().getAttribute("aria-hidden")).toBe("true");
  const splitRing = moreRings.element().querySelector('[data-show-more-ring="working-waiting"]');
  expect(splitRing).not.toBeNull();
  expect(splitRing?.getAttribute("aria-label")).toBe("1 working, 1 waiting");
  const workingArc = splitRing?.querySelector('[data-show-more-ring-arc="working"]');
  const waitingArc = splitRing?.querySelector('[data-show-more-ring-arc="waiting"]');
  expect(workingArc?.getAttribute("class")).toContain("text-info-foreground");
  expect(waitingArc?.getAttribute("class")).toContain("text-muted-foreground");
  expect(workingArc?.getAttribute("stroke-dasharray")).toBeTruthy();
  expect(waitingArc?.getAttribute("stroke-dasharray")).toBeTruthy();
  const doneIcon = moreRings.element().querySelector("[data-show-more-done]");
  expect(doneIcon).not.toBeNull();
  expect(doneIcon?.getAttribute("class")).toContain("text-success-foreground");
  expect([...moreRings.element().children]).toEqual([splitRing, doneIcon]);
  expect(moreRings.element().querySelector("[data-show-more-needs-input]")).toBeNull();
  expect(moreRings.element().querySelector("[data-show-more-failed]")).toBeNull();

  // Tabbing to the "Show 5 more" button opens the count tooltip without adding a second description.
  (toggle.element() as HTMLElement).focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(moreButton.element());
  await expect
    .poll(() => document.querySelector('[data-slot="tooltip-popup"]')?.textContent)
    .toBe("1 working, 1 waiting, 1 done");
  await expect.element(moreButton).toHaveAccessibleDescription("1 working, 1 waiting, 1 done");
  expect(
    (moreButton.element().getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean),
  ).toHaveLength(1);

  await moreButton.click();
  expect(
    screen
      .getByRole("listitem")
      .elements()
      .slice(1, -1)
      .map((row) => row.textContent),
  ).toEqual([
    "Needs input worker",
    "Open worker",
    "Second working worker",
    "Project thread 0",
    "Waiting worker",
    "Project thread 1",
    "Project thread 2",
    "Finished worker",
  ]);

  await screen.getByRole("button", { name: "Show less" }).click();
  await expect.element(screen.getByText("Finished worker")).not.toBeInTheDocument();

  (toggle.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Needs input worker")).not.toBeInTheDocument();

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Needs input worker")).toBeVisible();
});

it("shows the PM's own status icon when it has no unsettled subthreads and hides it when subthreads exist (#31)", async () => {
  const waitingLead = makeThreadFixture({
    id: ThreadId.make("test-lead-own-status"),
    title: "G3 PM",
    runtime: {
      status: "idle" as const,
      activeRunId: null,
      providerInstanceId: "claudeAgent" as never,
      providerName: "Claude",
      lastError: null,
      updatedAt: NOW,
    },
  });
  const leadRowKey = projectLeadThreadKey(waitingLead);
  const project = {
    id: waitingLead.projectId,
    environmentId: waitingLead.environmentId,
    title: "t3code",
    workspaceRoot: "/tmp/t3code",
    defaultModelSelection: waitingLead.modelSelection,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    leadThreadId: waitingLead.id,
  };
  const group = planSidebarLeadGroups({
    configuredProjects: [project],
    threads: [waitingLead],
    renderedThreads: [waitingLead],
    now: NOW,
    folderMode: true,
  }).byLead.get(leadRowKey)!;

  await using screen = await render(
    <ul>
      <SidebarLeadGroup
        lead={waitingLead}
        leadRowKey={leadRowKey}
        display={{
          expanded: false,
          ...visibleLeadHub(group, {
            currentThreadKey: null,
            expanded: false,
            showAll: false,
            now: NOW,
          }),
        }}
        onToggle={() => {}}
        onToggleShowAll={() => {}}
        renderLead={({ toggle, summary }) => (
          <li>
            {toggle}
            <span>{waitingLead.title}</span>
            {summary}
          </li>
        )}
        renderSubagent={() => null}
        renderProjectThread={() => null}
      />
    </ul>,
  );
  await expect.element(screen.getByRole("img", { name: "Waiting" })).toBeVisible();
});

it("renders the missing project lead warning", async () => {
  await using screen = await render(<LeadMissingBadge />);
  await expect.element(screen.getByText("Lead missing")).toBeVisible();
});

it("keeps the PM title aligned when the last server outcome settles and the chevron goes away", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());

  const baseLead = makeThreadFixture({
    id: ThreadId.make("test-lead-server-count"),
    title: "G3 PM",
    unsettledSubagentOutcomes: { done: 2, failed: 0 },
  });
  const leadRowKey = projectLeadThreadKey(baseLead);
  const project = {
    id: baseLead.projectId,
    environmentId: baseLead.environmentId,
    title: "t3code",
    workspaceRoot: "/tmp/t3code",
    defaultModelSelection: baseLead.modelSelection,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    leadThreadId: baseLead.id,
  };

  function Group() {
    const [count, setCount] = useState<number | undefined>(2);
    const { unsettledSubagentOutcomes: _prev, ...rest } = baseLead;
    const lead =
      count === undefined
        ? rest
        : { ...rest, unsettledSubagentOutcomes: { done: count, failed: 0 } };
    const group = planSidebarLeadGroups({
      configuredProjects: [project],
      threads: [lead],
      renderedThreads: [lead],
      now: NOW,
      folderMode: true,
    }).byLead.get(leadRowKey)!;
    return (
      <>
        <button type="button" onClick={() => setCount(undefined)}>
          Settle all
        </button>
        <ul>
          <SidebarLeadGroup
            lead={lead}
            leadRowKey={leadRowKey}
            display={{
              expanded: false,
              ...visibleLeadHub(group, {
                currentThreadKey: null,
                expanded: false,
                showAll: false,
                now: NOW,
              }),
            }}
            onToggle={() => {}}
            onToggleShowAll={() => {}}
            renderLead={({ toggle, summary }) => (
              <li className="flex items-center gap-1.5">
                {toggle}
                <span>{lead.title}</span>
                {summary}
              </li>
            )}
            renderSubagent={() => null}
            renderProjectThread={() => null}
          />
        </ul>
      </>
    );
  }

  await using screen = await render(<Group />);
  const summary = screen.getByRole("img", { name: "2 done" });
  await expect.element(summary).toBeVisible();
  expect(summary.element().querySelectorAll("svg")).toHaveLength(2);
  expect(summary.element().textContent).toBe("");
  const toggle = screen.getByRole("button", { name: "Toggle project lead group" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  const title = screen.getByText(baseLead.title).element();
  const titleLeft = title.getBoundingClientRect().left;
  await screen.getByRole("button", { name: "Settle all" }).click();
  await expect.element(summary).not.toBeInTheDocument();
  await expect.element(toggle).not.toBeInTheDocument();
  expect(title.getBoundingClientRect().left).toBe(titleLeft);
});

const pm = makeThreadFixture({ id: ThreadId.make("completion-pm"), runtime: null });
const child = makeThreadFixture({
  id: ThreadId.make("completion-child"),
  runtime: {
    status: "running",
    activeRunId: RunId.make("completion-run"),
    providerInstanceId: pm.modelSelection.instanceId,
    providerName: "Codex",
    lastError: null,
    updatedAt: NOW,
  },
  lineage: { parentThreadId: pm.id, rootThreadId: pm.id, relationshipToParent: "subagent" },
  createdBy: "agent",
});
const success = {
  runId: RunId.make("completion-run"),
  status: "completed" as const,
  requestedAt: NOW,
  startedAt: NOW,
  completedAt: NOW,
  assistantMessageId: null,
};

function collapsedHeader(members: readonly LeadThread[], lead: LeadThread = pm, expanded = false) {
  const key = projectLeadThreadKey(lead);
  const threads = [lead, ...members];
  const group = planSidebarLeadGroups({
    configuredProjects: [
      {
        id: lead.projectId,
        environmentId: lead.environmentId,
        leadThreadId: lead.id,
        title: "test",
        workspaceRoot: "/test",
        defaultModelSelection: lead.modelSelection,
        scripts: [],
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    threads,
    renderedThreads: threads,
    now: NOW,
    folderMode: true,
  }).byLead.get(key)!;
  return (
    <SidebarLeadGroup
      lead={lead}
      leadRowKey={key}
      display={{
        expanded,
        ...visibleLeadHub(group, {
          currentThreadKey: null,
          expanded,
          showAll: false,
          now: NOW,
        }),
      }}
      onToggle={() => {}}
      onToggleShowAll={() => {}}
      renderLead={({ summary }) => <div>{summary}</div>}
      renderProjectThread={() => null}
      renderSubagent={() => null}
    />
  );
}

it("drops a disconnected running worker without reporting completion", async () => {
  const lead = { ...pm, latestRun: success, lastVisitedAt: "2026-11-29T19:00:00.000Z" };
  await using screen = await render(collapsedHeader([child], lead));
  await expect.element(screen.getByRole("img", { name: "1 working" })).toBeVisible();
  await screen.rerender(collapsedHeader([{ ...child, connectionPhase: "offline" }], lead));
  expect(screen.container.querySelector('[data-aggregate-kind="done"]')).toBeNull();
  expect(
    screen.container.querySelector('[aria-label="1 done"], [data-aggregate-exiting]'),
  ).toBeNull();
});

it("flashes the sole project thread's completion under an idle PM", async () => {
  const projectThread = makeThreadFixture({
    id: ThreadId.make("project-work"),
    runtime: child.runtime,
  });
  await using screen = await render(collapsedHeader([projectThread]));
  await expect.element(screen.getByRole("img", { name: "1 working" })).toBeVisible();
  await screen.rerender(collapsedHeader([{ ...projectThread, runtime: null, latestRun: success }]));
  expect(screen.container.querySelector("[data-aggregate-exiting]")).not.toBeNull();
});

it.each(["interrupted", "cancelled", "rolled_back"] as const)(
  "clears working without a completion for a %s run",
  async (status) => {
    await using screen = await render(collapsedHeader([child]));
    await screen.rerender(
      collapsedHeader([{ ...child, runtime: null, latestRun: { ...success, status } }]),
    );
    expect(
      screen.container.querySelector('[aria-label="1 done"], [data-aggregate-exiting]'),
    ).toBeNull();
  },
);

it("shows the same failure on reload when the shell omits the direct worker", async () => {
  const lead = {
    ...pm,
    unsettledFinishedSubagentCount: 1,
    unsettledSubagentOutcomes: { done: 0, failed: 1 },
  };
  await using screen = await render(collapsedHeader([], lead));
  await expect.element(screen.getByRole("img", { name: "1 failed" })).toBeVisible();
  expect(
    screen.container.querySelector('[aria-label="1 done"], [data-aggregate-exiting]'),
  ).toBeNull();
});

it("keeps a failed worker out of the done count", async () => {
  await using screen = await render(collapsedHeader([child]));
  await screen.rerender(
    collapsedHeader([{ ...child, runtime: null, latestRun: { ...success, status: "failed" } }]),
  );
  await expect.element(screen.getByRole("img", { name: "1 failed" })).toBeVisible();
  expect(
    screen.container.querySelector('[aria-label="1 done"], [data-aggregate-exiting]'),
  ).toBeNull();
});

it("flashes only for the worker that completes while the needs-input role swaps", async () => {
  const other = { ...child, id: ThreadId.make("other-child"), hasPendingUserInput: true };
  await using screen = await render(collapsedHeader([child, other]));
  await screen.rerender(
    collapsedHeader([
      { ...child, hasPendingUserInput: true },
      { ...other, hasPendingUserInput: false, runtime: null, latestRun: success },
    ]),
  );
  expect(screen.container.querySelector("[data-aggregate-exiting]")).toBeNull();
  await screen.rerender(collapsedHeader([child, other]));
  await screen.rerender(collapsedHeader([{ ...child, runtime: null, latestRun: success }, other]));
  expect(screen.container.querySelector("[data-aggregate-exiting]")).not.toBeNull();
});

const visitedFailedPm = {
  ...pm,
  latestRun: { ...success, status: "failed" as const },
  lastVisitedAt: "2026-11-30T19:02:00.000Z",
};

it("keeps a visited failed PM's own Failed ring when it has no subthreads", async () => {
  await using screen = await render(collapsedHeader([], visitedFailedPm));
  await expect.element(screen.getByRole("img", { name: "Failed" })).toBeVisible();
});

it("keeps a failed PM's own failure visible beside unsettled subthreads", async () => {
  const failedChild = {
    ...child,
    id: ThreadId.make("failed-child"),
    runtime: null,
    latestRun: { ...success, status: "failed" as const },
  };
  await using screen = await render(collapsedHeader([child], visitedFailedPm));
  await expect.element(screen.getByRole("img", { name: "Failed" })).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "1 working" })).toBeVisible();

  await screen.rerender(collapsedHeader([child, failedChild], visitedFailedPm));
  await expect.element(screen.getByRole("img", { name: "2 failed" })).toBeVisible();

  await screen.rerender(collapsedHeader([child, failedChild], visitedFailedPm, true));
  await expect.element(screen.getByRole("img", { name: "Failed" })).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "1 working" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("img", { name: "2 failed" })).not.toBeInTheDocument();
});

it("hides the header while expanded when an idle PM has unsettled subthreads", async () => {
  await using screen = await render(collapsedHeader([child], pm, true));
  await expect.element(screen.getByRole("img", { name: "1 working" })).not.toBeInTheDocument();
  expect(screen.container.querySelector('[data-testid="sidebar-lead-summary"]')).toBeNull();
});

it.each([
  { kind: "worker", thread: child },
  {
    kind: "project thread",
    thread: makeThreadFixture({ id: ThreadId.make("project-work"), runtime: child.runtime }),
  },
])("drops the last $kind's completion exit ring when expanding a failed PM", async ({ thread }) => {
  const finished = { ...thread, runtime: null, latestRun: success };
  await using screen = await render(collapsedHeader([thread], visitedFailedPm));
  await screen.rerender(collapsedHeader([finished], visitedFailedPm));
  expect(screen.container.querySelector("[data-aggregate-exiting]")).not.toBeNull();

  await screen.rerender(collapsedHeader([finished], visitedFailedPm, true));
  expect(screen.container.querySelector("[data-aggregate-exiting]")).toBeNull();
  await expect.element(screen.getByRole("img", { name: "Failed" })).toBeVisible();
});
