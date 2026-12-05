import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import type { EnvironmentOption } from "./BranchToolbar.logic";
import { BranchToolbarEnvironmentSelector } from "./BranchToolbarEnvironmentSelector";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { TooltipProvider } from "./ui/tooltip";

const serverEnv = EnvironmentId.make("env-server");
const macEnv = EnvironmentId.make("env-mac");
const offlineEnv = EnvironmentId.make("env-offline");

const MULTI_HOSTS: readonly EnvironmentOption[] = [
  {
    environmentId: serverEnv,
    projectId: ProjectId.make("gen-server"),
    label: "uit-gwserver",
    isPrimary: false,
    isDefault: true,
    online: true,
    machine: "server",
  },
  {
    environmentId: macEnv,
    projectId: ProjectId.make("gen-mac"),
    label: "uit-gwmbp",
    isPrimary: true,
    isDefault: false,
    online: true,
    machine: "laptop",
  },
  {
    environmentId: offlineEnv,
    projectId: null,
    label: "uit-vps",
    isPrimary: false,
    isDefault: false,
    online: false,
    machine: "server",
  },
];

describe("BranchToolbarEnvironmentSelector", () => {
  it("shows the default host, greys out offline hosts as Offline, and allows picking another connected host", async () => {
    const onEnvironmentChange = vi.fn();

    await using screen = await render(
      <TooltipProvider>
        <SharedTooltipProvider>
          <BranchToolbarEnvironmentSelector
            envLocked={false}
            environmentId={serverEnv}
            availableEnvironments={MULTI_HOSTS}
            onEnvironmentChange={onEnvironmentChange}
          />
        </SharedTooltipProvider>
      </TooltipProvider>,
      // Standalone composer control does not read router state.
      { router: false },
    );

    const trigger = screen.getByRole("combobox", { name: "Run on" });
    await expect.element(trigger).toHaveTextContent("uit-gwserver");

    await userEvent.click(trigger.element());

    const serverOption = page.getByRole("option", { name: /uit-gwserver/ });
    const macOption = page.getByRole("option", { name: /uit-gwmbp/ });
    const offlineOption = page.getByRole("option", { name: /uit-vps/ });

    await expect.element(serverOption).toBeVisible();
    await expect.element(macOption).toBeVisible();
    await expect.element(offlineOption).toBeVisible();
    expect(offlineOption.element().textContent).toContain("Offline");
    expect(offlineOption.element().getAttribute("aria-disabled")).toBe("true");
    expect(offlineOption.element().hasAttribute("data-disabled")).toBe(true);

    await userEvent.click(macOption.element());
    expect(onEnvironmentChange).toHaveBeenCalledWith(macEnv);
  });

  it("renders a plain chip with no dropdown when only one host is available", async () => {
    const onEnvironmentChange = vi.fn();

    await using screen = await render(
      <TooltipProvider>
        <SharedTooltipProvider>
          <BranchToolbarEnvironmentSelector
            envLocked={false}
            environmentId={serverEnv}
            availableEnvironments={[MULTI_HOSTS[0]!]}
            onEnvironmentChange={onEnvironmentChange}
          />
        </SharedTooltipProvider>
      </TooltipProvider>,
      // Standalone composer control does not read router state.
      { router: false },
    );

    await expect.element(screen.getByText("uit-gwserver")).toBeVisible();
    expect(screen.container.querySelector('[role="combobox"]')).toBeNull();
    expect(screen.container.querySelector("button")).toBeNull();
  });

  it("renders a plain chip with no dropdown once the thread is locked", async () => {
    const onEnvironmentChange = vi.fn();

    await using screen = await render(
      <TooltipProvider>
        <SharedTooltipProvider>
          <BranchToolbarEnvironmentSelector
            envLocked
            environmentId={serverEnv}
            availableEnvironments={MULTI_HOSTS}
            onEnvironmentChange={onEnvironmentChange}
          />
        </SharedTooltipProvider>
      </TooltipProvider>,
      // Standalone composer control does not read router state.
      { router: false },
    );

    await expect.element(screen.getByText("uit-gwserver")).toBeVisible();
    expect(screen.container.querySelector('[role="combobox"]')).toBeNull();
    expect(screen.container.querySelector("button")).toBeNull();
  });
});
