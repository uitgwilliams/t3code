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
it("shows another client's change while idle", async () => {
  const options = (enabled: boolean) => ({
    owner: true,
    hostname: "server",
    aliases: ["laptop"],
    config: { enabled, hosts: [{ alias: null, name: "server" }] },
  });
  const save = vi.fn(async (_config: unknown) => true);
  await using screen = await render(<MonitorForm allowed options={options(false)} onSave={save} />);
  await screen.rerender(<MonitorForm allowed options={options(true)} onSave={save} />);
  const toggle = screen.getByRole("switch", { name: "Enable system monitor" });
  await expect.element(toggle).toBeChecked();
  await userEvent.click(screen.getByRole("checkbox", { name: "laptop" }));
  expect(save).toHaveBeenLastCalledWith({
    enabled: true,
    hosts: [
      { alias: null, name: "server" },
      { alias: "laptop", name: "laptop" },
    ],
  });
});
it("uses the newest streamed config after a pending save succeeds", async () => {
  const options = (enabled: boolean, name: string) => ({
    owner: true,
    hostname: "server",
    aliases: ["laptop"],
    config: { enabled, hosts: [{ alias: null, name }] },
  });
  const response = Promise.withResolvers<boolean>();
  const save = vi.fn((_config: unknown) => response.promise);
  await using screen = await render(
    <MonitorForm allowed options={options(false, "server")} onSave={save} />,
  );
  await userEvent.click(screen.getByRole("switch", { name: "Enable system monitor" }));
  await screen.rerender(<MonitorForm allowed options={options(true, "server")} onSave={save} />);
  await screen.rerender(<MonitorForm allowed options={options(false, "Other")} onSave={save} />);
  response.resolve(true);
  await response.promise;

  const name = screen.getByRole("textbox", { name: "Display name for server" });
  await expect.element(name).toHaveValue("Other");
  await userEvent.click(screen.getByRole("checkbox", { name: "laptop" }));
  expect(save).toHaveBeenLastCalledWith({
    enabled: false,
    hosts: [
      { alias: null, name: "Other" },
      { alias: "laptop", name: "laptop" },
    ],
  });
});
it("rolls back a failing toggle after a name input is blurred without typing", async () => {
  const response = Promise.withResolvers<boolean>();
  const save = vi.fn((_config: unknown) => response.promise);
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
  await userEvent.click(screen.getByRole("textbox", { name: "Display name for server" }));
  await userEvent.tab();
  response.resolve(false);

  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(toggle).not.toBeChecked();
  expect(save).toHaveBeenCalledOnce();
});
it("keeps a streamed toggle when committing a name typed across the update", async () => {
  const options = (enabled: boolean) => ({
    owner: true,
    hostname: "server",
    aliases: [],
    config: { enabled, hosts: [{ alias: null, name: "server" }] },
  });
  const save = vi.fn(async (_config: unknown) => true);
  await using screen = await render(<MonitorForm allowed options={options(false)} onSave={save} />);
  const name = screen.getByRole("textbox", { name: "Display name for server" });
  await userEvent.type(name, " b");
  await screen.rerender(<MonitorForm allowed options={options(true)} onSave={save} />);
  await userEvent.type(name, "ox{Enter}");

  expect(save).toHaveBeenCalledExactlyOnceWith({
    enabled: true,
    hosts: [{ alias: null, name: "server box" }],
  });
});
it("keeps typing made while a failing save was pending", async () => {
  let release = (_ok: boolean) => {};
  const save = vi.fn((_config: unknown) => new Promise<boolean>((resolve) => (release = resolve)));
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
  await userEvent.click(screen.getByRole("switch", { name: "Enable system monitor" }));
  const name = screen.getByRole("textbox", { name: "Display name for server" });
  await userEvent.type(name, " box");
  release(false);
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(name).toHaveValue("server box");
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
