import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { LeadDirectNotice, LeadRunBanner } from "./LeadRunBanner";

it("shows the project lead marker beside the link to the lead without a stop button", async () => {
  await using screen = await render(
    <LeadRunBanner
      lead={scopeThreadRef(EnvironmentId.make("test"), ThreadId.make("lead"))}
      title="Router PM"
      onMessageLead={vi.fn()}
      onUnlock={vi.fn()}
    />,
  );

  await expect.element(screen.getByRole("link", { name: "Router PM" })).toBeVisible();
  expect(screen.container.querySelector("svg.lucide-network")).toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Send here anyway" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Message lead" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /stop/i })).not.toBeInTheDocument();
});

it("shows an unavailable state without a lead link, message lead button, or stop button", async () => {
  const onUnlock = vi.fn();
  await using screen = await render(
    <LeadRunBanner lead={null} title="Deleted PM" onUnlock={onUnlock} />,
  );

  await expect.element(screen.getByText("Run by Deleted PM")).toBeVisible();
  await expect.element(screen.getByText("Lead thread is unavailable.")).toBeVisible();
  expect(screen.container.querySelector("a")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Message lead" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /stop/i })).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Send here anyway" }).click();
  expect(onUnlock).toHaveBeenCalledOnce();
});

it("explains that both typed and dictated messages go directly when unlocked", async () => {
  const onLock = vi.fn();
  await using screen = await render(<LeadDirectNotice onLock={onLock} />);

  await expect
    .element(
      screen.getByText("Direct to this thread: typed and dictated messages go here with !direct."),
    )
    .toBeVisible();
  await screen.getByRole("button", { name: "Back to lead" }).click();
  expect(onLock).toHaveBeenCalledOnce();
});
