import { useState } from "react";
import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { LeadMissingBadge, SidebarLeadGroup } from "./SidebarLeadGroup";
import {
  LEAD_MEMBER_PREVIEW_COUNT,
  projectLeadThreadKey,
  visibleLeadMembers,
} from "./projectLead.logic";

it("collapses to the current worker, shows icon-only summary counts, and toggles with Show more", async () => {
  const lead = makeThreadFixture({ id: ThreadId.make("test-lead-group"), title: "G3 PM" });
  const leadRowKey = projectLeadThreadKey(lead);
  const workingWorker = makeThreadFixture({
    id: ThreadId.make("test-worker-working"),
    title: "Open worker",
    updatedAt: "2026-11-30T19:00:00.000Z",
    runtime: {
      status: "running",
      activeRunId: null,
      providerInstanceId: lead.modelSelection.instanceId,
      providerName: "Claude",
      lastError: null,
      updatedAt: "2026-11-30T19:00:00.000Z",
    },
  });
  const waitingWorker = makeThreadFixture({
    id: ThreadId.make("test-worker-waiting"),
    title: "Needs input worker",
    hasPendingUserInput: true,
    updatedAt: "2026-11-30T18:50:00.000Z",
  });
  const extraWorkers = Array.from({ length: LEAD_MEMBER_PREVIEW_COUNT }, (_, index) =>
    makeThreadFixture({
      id: ThreadId.make(`test-worker-done-${index}`),
      title: `Settled worker ${index}`,
      settledOverride: "settled",
      settledAt: `2026-11-30T18:${String(40 - index).padStart(2, "0")}:00.000Z`,
    }),
  );
  const members = [workingWorker, waitingWorker, ...extraWorkers];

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
            showAll,
            ...visibleLeadMembers(
              { members, workers: members },
              projectLeadThreadKey(workingWorker),
              expanded,
              showAll,
            ),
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
          renderMember={(thread) => (
            <li>
              <span>{thread.title}</span>
            </li>
          )}
        />
      </ul>
    );
  }
  await using screen = await render(<Group />);
  await expect.element(screen.getByRole("img", { name: "Project lead" })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Open worker")).toBeVisible();
  await expect.element(screen.getByText("Needs input worker")).not.toBeInTheDocument();

  await expect.element(screen.getByRole("img", { name: "1 working" })).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "1 waiting" })).toBeVisible();
  await expect
    .element(screen.getByRole("img", { name: `${LEAD_MEMBER_PREVIEW_COUNT} done` }))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("needs input");

  const toggle = screen.getByRole("button", { name: "Toggle project lead group" });
  expect(toggle.element().className).toContain("size-7");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");

  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Needs input worker")).toBeVisible();
  await expect.element(screen.getByText("Settled worker 3")).toBeVisible();
  await expect.element(screen.getByText("Settled worker 4")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /^Done ·/ })).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Show 2 more" }).click();
  await expect.element(screen.getByText("Settled worker 5")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Show less" })).toBeVisible();

  await screen.getByRole("button", { name: "Show less" }).click();
  await expect.element(screen.getByText("Settled worker 5")).not.toBeInTheDocument();

  (toggle.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Open worker")).toBeVisible();
  await expect.element(screen.getByText("Needs input worker")).not.toBeInTheDocument();

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Needs input worker")).toBeVisible();
});

it("renders the missing project lead warning", async () => {
  await using screen = await render(<LeadMissingBadge />);
  await expect.element(screen.getByText("Lead missing")).toBeVisible();
});
