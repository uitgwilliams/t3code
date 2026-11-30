import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { LeadMissingBadge, SidebarLeadGroup } from "./SidebarLeadGroup";

it("collapses the lead, keeps the current worker, and starts Done closed", async () => {
  const lead = makeThreadFixture({ id: ThreadId.make("test-lead-group"), title: "Coordination" });
  const worker = makeThreadFixture({
    id: ThreadId.make("test-worker-group"),
    title: "Open worker",
  });
  const peer = makeThreadFixture({ title: "Unmanaged thread" });
  const done = makeThreadFixture({
    id: ThreadId.make("test-settled-group"),
    title: "Settled worker",
    settledOverride: "settled",
  });
  await using screen = await render(
    <ul>
      <SidebarLeadGroup
        lead={lead}
        members={[worker, peer, done]}
        currentThreadKey={`${worker.environmentId}:${worker.id}`}
        memberKind={(thread) => (thread.id === peer.id ? "unmanaged" : "worker")}
        renderLead={({ marker, toggle, summary }) => (
          <li>
            <span>{lead.title}</span>
            {marker}
            {toggle}
            {summary}
          </li>
        )}
        renderMember={(thread, label) => (
          <li>
            <span>{thread.title}</span>
            {label}
          </li>
        )}
        onOpenAutomations={() => {}}
      />
    </ul>,
  );
  await expect.element(screen.getByRole("img", { name: "Project lead" })).toBeVisible();
  await expect.element(screen.getByText("Lead", { exact: true })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /^Done · 1/ }))
    .toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Settled worker")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /^Done · 1/ }).click();
  await expect.element(screen.getByText("Settled worker")).toBeVisible();
  await screen.getByRole("button", { name: "Toggle project lead group" }).click();
  await expect.element(screen.getByText("Open worker")).toBeVisible();
  await expect.element(screen.getByText("Unmanaged thread")).not.toBeInTheDocument();
  await expect.element(screen.getByText("1 done", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Toggle project lead group" }).click();
  await screen.getByRole("button", { name: /^Done · 1/ }).click();
});

it("renders the missing project lead warning", async () => {
  await using screen = await render(<LeadMissingBadge />);
  await expect.element(screen.getByText("Lead missing")).toBeVisible();
});
