import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useNowMinute } from "../../hooks/useNowMinute";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { SidebarUsageCounters } from "./SidebarUsageCounters";

vi.mock("../../hooks/useNowMinute", { spy: true });

const { resetsAt } = vi.hoisted(() => ({ resetsAt: "2026-12-03T19:00:00Z" }));

vi.mock("../../state/presentation", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../state/presentation")>();
  const { Atom } = await import("effect/reactivity");
  const checkedAt = "2026-11-27T16:00:00Z";
  return {
    ...original,
    environmentPresentations: {
      ...original.environmentPresentations,
      presentationsWithProvidersAtom: Atom.make(
        new Map([
          [
            "test",
            {
              entry: { target: { label: "Test" } },
              serverConfig: {
                providers: [
                  { driver: "codex", usedPercent: 32 },
                  { driver: "claudeAgent", usedPercent: 59 },
                  { driver: "antigravity", usedPercent: 43 },
                ].map(({ driver, usedPercent }) => ({
                  instanceId: driver,
                  driver,
                  enabled: true,
                  installed: true,
                  status: "ready",
                  auth: { status: "authenticated" },
                  usageLimits: {
                    checkedAt,
                    windows: [
                      {
                        id: "weekly",
                        label: "Weekly",
                        kind: "weekly",
                        usedPercent,
                        resetsAt: driver === "codex" ? resetsAt : "invalid",
                      },
                    ],
                  },
                })),
              },
            },
          ],
        ]),
      ),
    },
  };
});

it("shows reset details, toggles auto-order, and preserves manual drag order", async () => {
  vi.mocked(useNowMinute).mockReturnValue("2026-12-03T18:00");
  using _clock = {
    [Symbol.dispose]() {
      vi.mocked(useNowMinute).mockRestore();
    },
  };
  const key = "t3code:sidebar-usage:v1";
  const initial = localStorage.getItem(key);
  using _storage = {
    [Symbol.dispose]() {
      if (initial === null) localStorage.removeItem(key);
      else localStorage.setItem(key, initial);
    },
  };
  localStorage.removeItem(key);
  const onClick = vi.fn();
  await using screen = await render(
    <ul>
      <SidebarUsageCounters onClick={onClick} fallback={null} />
    </ul>,
  );

  const codex = screen.getByRole("button", { name: /Codex.*Weekly.*68% remaining/ });
  const claude = screen.getByRole("button", { name: /Claude.*Weekly.*41% remaining/ });
  const autoOrder = page.getByRole("menuitemcheckbox", { name: "Auto-order by remaining" });

  await expect.element(screen.getByRole("button").first()).toHaveTextContent("41%");
  await userEvent.dragAndDrop(claude, codex, { steps: 12 });
  await expect.element(screen.getByRole("button").first()).toHaveTextContent("41%");
  expect(localStorage.getItem(key)).toBeNull();

  await codex.hover();
  const resetLabel = page.getByText(`Resets ${formatDateTimeTimestamp(resetsAt, "locale")}`);
  await expect.element(resetLabel).toBeVisible();
  await claude.hover();
  await expect.element(page.getByText("Claude · Weekly · 41% remaining")).toBeVisible();
  await expect.element(resetLabel).not.toBeInTheDocument();

  await userEvent.click(codex, { button: "right" });
  await expect.element(autoOrder).toHaveAttribute("aria-checked", "true");
  await autoOrder.click();
  await expect.element(screen.getByRole("button").first()).toHaveTextContent("68%");
  expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toMatchObject({ autoOrder: false });

  // dnd-kit swallows clicks for 50 ms after a pointer drag, so click before dragging.
  await codex.click();
  expect(onClick).toHaveBeenCalledOnce();

  codex.element().focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowRight}");
  await userEvent.keyboard(" ");
  await expect.element(screen.getByRole("button").first()).toHaveTextContent("41%");

  await userEvent.dragAndDrop(claude, codex, { steps: 12 });
  await expect.element(screen.getByRole("button").first()).toHaveTextContent("68%");

  await userEvent.click(codex, { button: "right" });
  await expect.element(autoOrder).toHaveAttribute("aria-checked", "false");
  await autoOrder.click();
  await expect.element(screen.getByRole("button").first()).toHaveTextContent("41%");

  await userEvent.click(codex, { button: "right" });
  await autoOrder.click();
  await expect.element(screen.getByRole("button").first()).toHaveTextContent("68%");
  expect(onClick).toHaveBeenCalledOnce();
});
