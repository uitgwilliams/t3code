import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { LeadRunBanner } from "./LeadRunBanner";

it("shows the project lead marker beside the link to the lead", async () => {
  await using screen = await render(
    <LeadRunBanner
      lead={scopeThreadRef(EnvironmentId.make("test"), ThreadId.make("lead"))}
      title="Router PM"
      onMessageLead={vi.fn()}
      onUnlock={vi.fn()}
      onInterrupt={vi.fn()}
      canInterrupt={false}
      canOperateThread
      runId={null}
    />,
  );

  await expect.element(screen.getByRole("link", { name: "Router PM" })).toBeVisible();
  expect(screen.container.querySelector("svg.lucide-bot-message-square")).toBeInTheDocument();
});
