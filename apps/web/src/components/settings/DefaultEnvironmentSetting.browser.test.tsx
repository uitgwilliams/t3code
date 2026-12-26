import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  __setClientSettingsForTests,
  getClientSettings,
  updateClientSettings,
  useClientSettingsHydrated,
} from "~/hooks/useSettings";
import {
  type EnvironmentPresentation,
  useLocalEnvironmentId,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { render } from "../../../test/render";
import { DefaultEnvironmentSetting } from "./DefaultEnvironmentSetting";

vi.mock("~/hooks/useSettings", { spy: true });
vi.mock("~/state/environments", { spy: true });

const serverEnv = EnvironmentId.make("env-server");
const macEnv = EnvironmentId.make("env-mac");

function makeEnvironment(
  environmentId: EnvironmentId,
  label: string,
  phase: "connected" | "disconnected" | "offline" | "available" | "unsupported",
  machine: "server" | "laptop" | null,
  enabled = true,
): EnvironmentPresentation {
  return {
    environmentId,
    label,
    displayUrl: null,
    relayManaged: false,
    entry: { enabled, target: { _tag: "SavedConnectionTarget", label } } as never,
    connection: { phase } as never,
    serverConfig: machine === null ? null : { environment: { platform: { machine } } },
  } as unknown as EnvironmentPresentation;
}

describe("DefaultEnvironmentSetting", () => {
  it("shows the automatic fallback host, marks offline hosts, and saves the chosen default host", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, defaultEnvironmentId: null });

    vi.mocked(useClientSettingsHydrated).mockReturnValue(true);
    stack.defer(() => vi.mocked(useClientSettingsHydrated).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(macEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useLocalEnvironmentId).mockReturnValue(macEnv);
    stack.defer(() => vi.mocked(useLocalEnvironmentId).mockRestore());
    const updateSpy = vi.mocked(updateClientSettings).mockResolvedValue(undefined);
    stack.defer(() => updateSpy.mockRestore());

    const environments = [
      makeEnvironment(macEnv, "uit-gwmbp", "connected", "laptop"),
      makeEnvironment(serverEnv, "uit-gwserver", "disconnected", "server"),
    ];

    await using screen = await render(<DefaultEnvironmentSetting environments={environments} />);

    const trigger = screen.getByRole("combobox", { name: "Default host" });
    await expect.element(trigger).toHaveTextContent("Automatic (uit-gwmbp)");

    await userEvent.click(trigger.element());
    const serverOption = page.getByRole("option", { name: /uit-gwserver/ });
    await expect.element(serverOption).toBeVisible();
    expect(serverOption.element().textContent).toContain("Offline");

    await userEvent.click(serverOption.element());
    expect(updateSpy).toHaveBeenCalledWith({ defaultEnvironmentId: serverEnv });

    await screen.rerender(
      <DefaultEnvironmentSetting
        environments={[
          environments[0]!,
          makeEnvironment(EnvironmentId.make("unloaded"), "Unloaded", "connected", null),
          makeEnvironment(serverEnv, "uit-gwserver", "connected", "server"),
        ]}
      />,
    );
    await expect.element(trigger).toHaveTextContent("Automatic (uit-gwserver)");
  });

  it("shows a disabled saved default host with Off status instead of falling back to Automatic", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, defaultEnvironmentId: serverEnv });

    vi.mocked(useClientSettingsHydrated).mockReturnValue(true);
    stack.defer(() => vi.mocked(useClientSettingsHydrated).mockRestore());
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(macEnv);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useLocalEnvironmentId).mockReturnValue(macEnv);
    stack.defer(() => vi.mocked(useLocalEnvironmentId).mockRestore());

    const environments = [
      makeEnvironment(macEnv, "uit-gwmbp", "connected", "laptop", true),
      makeEnvironment(serverEnv, "uit-gwserver", "available", "server", false),
    ];

    await using screen = await render(<DefaultEnvironmentSetting environments={environments} />);

    const trigger = screen.getByRole("combobox", { name: "Default host" });
    await expect.element(trigger).toBeVisible();
    expect(trigger.element().textContent).toContain("uit-gwserver");
    expect(trigger.element().textContent).toContain("Off");
    expect(trigger.element().textContent).not.toContain("Automatic");

    await userEvent.click(trigger.element());
    const serverOption = page.getByRole("option", { name: /uit-gwserver/ });
    await expect.element(serverOption).toBeVisible();
    expect(serverOption.element().textContent).toContain("Off");
    expect(serverOption.element().textContent).not.toContain("Offline");
  });
});
