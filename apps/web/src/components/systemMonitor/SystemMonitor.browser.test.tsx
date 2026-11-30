import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { FrameChip } from "./SystemMonitor";
import { MonitorForm } from "./MonitorSettings";
import "~/index.css";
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
it("saves each host change as it happens", async () => {
  const save = vi.fn(async (_config: unknown) => true);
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
  await userEvent.click(screen.getByRole("switch", { name: "Enable system monitor" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "laptop" }));
  const name = screen.getByRole("textbox", { name: "Display name for laptop" });
  await userEvent.clear(name);
  await userEvent.type(name, "Work{Enter}");
  await userEvent.click(screen.getByRole("button", { name: "Move Work up" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "This server" }));
  expect(save).toHaveBeenCalledTimes(5);
  expect(save).toHaveBeenLastCalledWith({
    enabled: true,
    hosts: [{ alias: "laptop", name: "Work" }],
  });
});
it("saves a quick reversal after the pending save finishes", async () => {
  let release = () => {};
  const save = vi.fn(
    (_config: unknown) => new Promise<boolean>((resolve) => (release = () => resolve(true))),
  );
  await using screen = await render(
    <MonitorForm
      allowed
      options={{
        owner: true,
        hostname: "server",
        aliases: [],
        config: { enabled: false, hosts: [{ alias: null, name: "server" }] },
      }}
      onSave={save}
    />,
  );
  const toggle = screen.getByRole("switch", { name: "Enable system monitor" });
  await userEvent.click(toggle);
  await userEvent.click(toggle);
  release();
  await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  release();
  expect(save).toHaveBeenLastCalledWith({
    enabled: false,
    hosts: [{ alias: null, name: "server" }],
  });
});
it("keeps controls inert without terminal access", async () => {
  await using screen = await render(
    <MonitorForm
      allowed={false}
      options={{
        owner: false,
        hostname: "server",
        aliases: [],
        config: { enabled: false, hosts: [{ alias: null, name: "server" }] },
      }}
      onSave={async () => true}
    />,
  );
  await expect
    .element(screen.getByText("Changing monitor settings needs terminal access here."))
    .toBeVisible();
});
