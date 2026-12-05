import { useState } from "react";
import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { LeadMissingBadge, SidebarLeadGroup } from "./SidebarLeadGroup";
import { planSidebarLeadGroups, projectLeadThreadKey, visibleLeadHub } from "./projectLead.logic";

const NOW = "2026-11-30T19:00:00.000Z";

it("shows one newest-first page of workers and project threads plus older live rows", async () => {
  const lead = makeThreadFixture({ id: ThreadId.make("test-lead-group"), title: "G3 PM" });
  const leadRowKey = projectLeadThreadKey(lead);
  const workingWorker = makeThreadFixture({
    id: ThreadId.make("test-worker-working"),
    title: "Open worker",
    delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
    updatedAt: NOW,
    runtime: {
      status: "running",
      activeRunId: null,
      providerInstanceId: lead.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: NOW,
    },
  });
  const waitingWorker = makeThreadFixture({
    id: ThreadId.make("test-worker-waiting"),
    title: "Needs input worker",
    delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
    hasPendingUserInput: true,
    updatedAt: "2026-11-30T18:30:00.000Z",
  });
  const finishedWorker = makeThreadFixture({
    id: ThreadId.make("test-worker-done"),
    title: "Finished worker",
    delegatedFrom: { environmentId: lead.environmentId, threadId: lead.id, title: lead.title },
    updatedAt: "2026-11-30T18:45:00.000Z",
  });
  const projectThreads = Array.from({ length: 7 }, (_, index) =>
    makeThreadFixture({
      id: ThreadId.make(`test-proj-thread-${index}`),
      title: `Project thread ${index}`,
      updatedAt: `2026-11-30T18:${String(40 - index).padStart(2, "0")}:00.000Z`,
      latestUserMessageAt: index === 0 ? "2026-11-30T18:55:00.000Z" : null,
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
    threads: [lead, workingWorker, waitingWorker, finishedWorker, ...projectThreads],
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

  for (const label of ["1 working", "1 waiting", "1 done"]) {
    const summary = screen.getByRole("img", { name: label });
    await expect.element(summary).toBeVisible();
    expect(summary.element().textContent).toBe("");
  }
  const waitingSummary = screen.getByRole("img", { name: "1 waiting" });
  const waitingIconClass =
    waitingSummary.element().querySelector("svg")?.getAttribute("class") ?? "";
  expect(waitingIconClass).toContain("text-muted-foreground");
  expect(waitingIconClass).not.toContain("text-warning");
  expect(waitingIconClass).toContain("lucide-circle-dot-dashed");
  await expect
    .element(
      screen.getByRole("img", {
        name: "7 project threads",
      }),
    )
    .toBeVisible();

  const toggle = screen.getByRole("button", { name: "Toggle project lead group" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");

  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("button", { name: "Subagents" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /^Project threads · / }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("Project thread 1")).toBeVisible();
  expect(
    screen
      .getByRole("listitem")
      .elements()
      .slice(1, -1)
      .map((row) => row.textContent),
  ).toEqual([
    "Open worker",
    "Project thread 0",
    "Finished worker",
    "Project thread 1",
    "Project thread 2",
    "Needs input worker",
  ]);
  await expect.element(screen.getByText("Project thread 3")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Show 4 more" }).click();
  await expect.element(screen.getByText("Project thread 6")).toBeVisible();

  await screen.getByRole("button", { name: "Show less" }).click();
  await expect.element(screen.getByText("Project thread 6")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Needs input worker")).toBeVisible();

  (toggle.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Project thread 0")).not.toBeInTheDocument();

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Project thread 0")).toBeVisible();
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
  expect(summary.element().textContent).toBe("2");
  await screen.getByRole("button", { name: "Settle all" }).click();
  await expect.element(screen.getByRole("img", { name: "2 done" })).not.toBeInTheDocument();
});
