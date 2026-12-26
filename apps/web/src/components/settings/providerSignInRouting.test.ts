import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { readChatGptSignInRouting } from "./providerSignInRouting";

vi.mock("../../state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  return { primaryEnvironmentIdAtom: Atom.make("local") };
});

vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const connected = Atom.make({ connection: { phase: "connected" } });
  return { environmentPresentations: { presentationAtom: () => connected } };
});

vi.mock("../../state/session", () => ({
  readPreparedConnection: (environmentId: EnvironmentId) =>
    environmentId === "local"
      ? { target: { _tag: "PrimaryConnectionTarget" }, httpBaseUrl: "http://127.0.0.1:3773" }
      : { target: { _tag: "BearerConnectionTarget" }, httpBaseUrl: "https://remote.example.com" },
}));

afterEach(() => vi.unstubAllGlobals());

it.each([
  { platform: "darwin", primaryAuthEnvironmentId: null },
  { platform: "linux", primaryAuthEnvironmentId: EnvironmentId.make("local") },
])(
  "routes remote ChatGPT sign-in on $platform desktop",
  ({ platform, primaryAuthEnvironmentId }) => {
    vi.stubGlobal("window", { desktopBridge: { getClientPlatform: () => platform } });

    expect(readChatGptSignInRouting(EnvironmentId.make("remote"))).toEqual({
      clientCallback: true,
      remoteWeb: false,
      primaryAuthEnvironmentId,
    });
  },
);
