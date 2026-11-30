import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { FrameChip } from "./SystemMonitor";
import { MonitorForm } from "./MonitorSettings";
it("opens the monitor from the footer", async () => {
  const open = vi.fn();
  await using screen = await render(
    <FrameChip
      data={{
        counts: { running: 0, queued: 0, over: 0 },
        updated: 100,
        queue: { updated_at: 100, jobs: [] },
        hosts: [],
      }}
      onOpen={open}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "System monitor" }));
  expect(open).toHaveBeenCalledOnce();
});
it("enables, selects, renames, reorders and removes hosts before saving", async () => {
  const save = vi.fn(async () => true);
  await using screen = await render(
    <MonitorForm
      allowed
      options={{
        owner: true,
        hostname: "server",
        aliases: ["laptop"],
        config: { enabled: false, hosts: [{ alias: null, name: "server" }] },
      }}
      onSave={save}
    />,
  );
  await userEvent.click(screen.getByRole("checkbox", { name: "Enable system monitor" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "laptop" }));
  const name = screen.getByRole("textbox", { name: "Display name for laptop" });
  await userEvent.clear(name);
  await userEvent.type(name, "Work");
  await userEvent.click(screen.getByRole("button", { name: "Move Work up" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "This server" }));
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(save).toHaveBeenCalledWith({ enabled: true, hosts: [{ alias: "laptop", name: "Work" }] });
});
