import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarRowLayoutRow } from "./SidebarRowLayoutRow";

describe("SidebarRowLayoutRow", () => {
  // A release outside the dialog leaves its outside-press handler armed, and the next click inside
  // closes the dialog.
  it("releases a dragged layout item inside the dialog", async () => {
    // At the default narrow viewport the overlay ends up away from the pointer, so the release
    // never lands on it.
    await page.viewport(1280, 900);
    await using screen = await render(<SidebarRowLayoutRow />);
    await userEvent.click(screen.getByRole("button", { name: "Customize" }));
    const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
    await expect.element(dialog).toBeVisible();

    const topLine = () =>
      [...dialog.element().querySelectorAll<HTMLElement>("[data-layout-item-line=top]")].map(
        (item) => item.dataset.layoutKey,
      );
    expect(topLine()).toEqual(["projectIcon", "title", "spacer-0", "time"]);

    const releases: EventTarget[] = [];
    const record = (event: MouseEvent) => {
      if (event.target) releases.push(event.target);
    };
    document.addEventListener("mouseup", record, true);
    try {
      await userEvent.dragAndDrop(
        dialog.getByRole("button", { name: "Move Spacer" }).first(),
        dialog.getByRole("button", { name: "Move Thread title", exact: true }),
        { steps: 10 },
      );
    } finally {
      document.removeEventListener("mouseup", record, true);
    }

    expect(topLine()).toEqual(["projectIcon", "spacer-0", "title", "time"]);
    expect(releases).toHaveLength(1);
    expect(dialog.element().contains(releases[0] as Node)).toBe(true);
  });
});
