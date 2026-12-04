import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A thread can be pinned and unpinned by keyboard shortcut without inline sidebar pin buttons",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("demo");
    const target = await t3.thread({ project, title: "Pin with keyboard", messages: ["first"] });
    await t3.thread({ project, title: "Other card", messages: ["first"] });
    await t3.open(target);
    await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();

    const card = screen.getByRole("button", "Pin with keyboard", { exact: false });
    await expect(card).toBeVisible();
    await expect(screen.getByText("Pinned", { exact: true })).toHaveCount(0);
    await expect(card.getByRole("button", "Pin thread")).toHaveCount(0);
    await expect(card.getByRole("button", "Unpin thread")).toHaveCount(0);

    await screen.getByRole("textbox").tap();
    await browser.keyboard.press("ControlOrMeta+Shift+P");
    await app.screenshot("after-keyboard-pin");
    await expect(screen.getByText("Pinned", { exact: true })).toBeVisible();
    await expect(card.getByRole("button", "Pin thread")).toHaveCount(0);
    await expect(card.getByRole("button", "Unpin thread")).toHaveCount(0);

    await browser.keyboard.press("ControlOrMeta+Shift+P");
    await app.screenshot("after-keyboard-unpin");
    await expect(screen.getByText("Pinned", { exact: true })).toHaveCount(0);
  },
);
