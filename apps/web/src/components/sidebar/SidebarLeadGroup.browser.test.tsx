import { useState } from "react";
import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { LeadMissingBadge, SidebarLeadGroup } from "./SidebarLeadGroup";
import { planSidebarLeadGroups, projectLeadThreadKey, visibleLeadHub } from "./projectLead.logic";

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

  // "Show 5 more" row displays ONLY hidden live rings (1 working, 1 waiting), not hidden done/idle rows.
  const moreRings = screen.getByTestId("sidebar-lead-more-rings");
  await expect.element(moreRings).toBeVisible();
  expect(moreRings.element().querySelector('[role="img"][aria-label="1 working"]')).not.toBeNull();
  expect(moreRings.element().querySelector('[role="img"][aria-label="1 waiting"]')).not.toBeNull();
  expect(moreRings.element().querySelector('[role="img"][aria-label="1 needs input"]')).toBeNull();
  expect(moreRings.element().querySelector('[role="img"][aria-label="1 done"]')).toBeNull();

  await screen.getByRole("button", { name: /^Show 5 more/ }).click();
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

it("keeps collapsed PM done count visible from server unsettledFinishedSubagentCount until settled", async () => {
  const baseLead = makeThreadFixture({
    id: ThreadId.make("test-lead-server-count"),
    title: "G3 PM",
    unsettledFinishedSubagentCount: 2,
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
    const { unsettledFinishedSubagentCount: _prev, ...rest } = baseLead;
    const lead = count === undefined ? rest : { ...rest, unsettledFinishedSubagentCount: count };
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
            shellOmitsIdleSubagents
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
  await screen.getByRole("button", { name: "Settle all" }).click();
  await expect.element(screen.getByRole("img", { name: "2 done" })).not.toBeInTheDocument();
});

it("never flashes a green check or counts done when a worker fails or swaps needs-input in the same render", async () => {
  const lead = makeThreadFixture({
    id: ThreadId.make("test-lead-completion-guard"),
    title: "G3 PM",
  });
  const leadRowKey = projectLeadThreadKey(lead);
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
  const runningRuntime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: "claudeAgent" as never,
    providerName: "Claude",
    lastError: null,
    updatedAt: NOW,
  };
  const failedRuntime = {
    status: "failed" as const,
    activeRunId: null,
    providerInstanceId: "claudeAgent" as never,
    providerName: "Claude",
    lastError: "boom",
    updatedAt: NOW,
  };
  const makeWorker = (id: string, overrides: Parameters<typeof makeThreadFixture>[0]) =>
    makeThreadFixture({
      projectId: lead.projectId,
      environmentId: lead.environmentId,
      id: ThreadId.make(id),
      title: id,
      createdBy: "agent",
      lineage: {
        rootThreadId: lead.id,
        parentThreadId: lead.id,
        relationshipToParent: "subagent",
      },
      ...overrides,
    });

  function Harness() {
    const [phase, setPhase] = useState<
      "sole-working" | "sole-failed" | "swap-before" | "swap-after" | "real-done"
    >("sole-working");

    const workers =
      phase === "sole-working"
        ? [makeWorker("w-sole", { runtime: runningRuntime })]
        : phase === "sole-failed"
          ? [
              makeWorker("w-sole", {
                runtime: failedRuntime,
                latestRun: {
                  runId: "run-fail" as never,
                  status: "failed",
                  requestedAt: NOW,
                  startedAt: NOW,
                  completedAt: NOW,
                  assistantMessageId: null,
                },
              }),
            ]
          : phase === "swap-before"
            ? [
                makeWorker("w-a", { runtime: runningRuntime }),
                makeWorker("w-b", { runtime: runningRuntime, hasPendingUserInput: true }),
              ]
            : phase === "swap-after"
              ? [
                  makeWorker("w-a", { runtime: runningRuntime, hasPendingUserInput: true }),
                  makeWorker("w-b", {
                    runtime: null,
                    latestRun: {
                      runId: "run-b-done" as never,
                      status: "completed",
                      requestedAt: NOW,
                      startedAt: NOW,
                      completedAt: NOW,
                      assistantMessageId: null,
                    },
                  }),
                ]
              : [
                  makeWorker("w-sole", {
                    runtime: null,
                    latestRun: {
                      runId: "run-sole-done" as never,
                      status: "completed",
                      requestedAt: NOW,
                      startedAt: NOW,
                      completedAt: NOW,
                      assistantMessageId: null,
                    },
                  }),
                ];

    const currentLead =
      phase === "sole-failed" ? { ...lead, unsettledFinishedSubagentCount: 1 } : lead;
    const allThreads = [currentLead, ...workers];
    const group = planSidebarLeadGroups({
      configuredProjects: [project],
      threads: allThreads,
      renderedThreads: allThreads,
      now: NOW,
      folderMode: true,
    }).byLead.get(leadRowKey)!;

    return (
      <>
        <button type="button" onClick={() => setPhase("sole-failed")}>
          Fail sole worker
        </button>
        <button type="button" onClick={() => setPhase("swap-before")}>
          Setup swap
        </button>
        <button type="button" onClick={() => setPhase("swap-after")}>
          Swap input
        </button>
        <button type="button" onClick={() => setPhase("sole-working")}>
          Restart sole worker
        </button>
        <button type="button" onClick={() => setPhase("real-done")}>
          Complete sole worker
        </button>
        <ul>
          <SidebarLeadGroup
            lead={currentLead}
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
              <li data-aggregate-row>
                {toggle}
                <span data-aggregate-title-slot>
                  <span data-aggregate-title>{lead.title}</span>
                </span>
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

  await using screen = await render(<Harness />);
  await expect.element(screen.getByRole("img", { name: "1 working" })).toBeVisible();

  // Blocker #2: sole working worker failing must show 1 failed, 0 done, and no green exit ghost.
  await screen.getByRole("button", { name: "Fail sole worker" }).click();
  await expect.element(screen.getByRole("img", { name: "1 failed" })).toBeVisible();
  expect(screen.container.querySelector('[role="img"][aria-label*="done"]')).toBeNull();
  expect(screen.container.querySelector('[data-aggregate-exiting="true"]')).toBeNull();

  // Blocker #1: w-a requests input in the same render w-b clears needs-input (net needsInput stays 1).
  await screen.getByRole("button", { name: "Setup swap" }).click();
  await expect.element(screen.getByRole("img", { name: "1 working" })).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "1 needs input" })).toBeVisible();
  await screen.getByRole("button", { name: "Swap input" }).click();
  await expect.element(screen.getByRole("img", { name: "1 needs input" })).toBeVisible();
  expect(screen.container.querySelector('[data-aggregate-exiting="true"]')).toBeNull();

  // Control: genuine working -> done DOES flash the green completion check ghost.
  await screen.getByRole("button", { name: "Restart sole worker" }).click();
  await expect.element(screen.getByRole("img", { name: "1 working" })).toBeVisible();
  await screen.getByRole("button", { name: "Complete sole worker" }).click();
  expect(screen.container.querySelector('[data-aggregate-exiting="true"]')).not.toBeNull();
});
