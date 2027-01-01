import * as NodeEvents from "node:events";
import type * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { HALO_WATCH_GRANT_CHANNEL, HALO_WATCH_INVOKE_CHANNEL } from "../ipc/channels.ts";
import { DesktopHaloWatch, make } from "./DesktopHaloWatch.ts";
import type { openNativeHaloWatch } from "./HaloWatchNative.ts";

const bundledUrl = "t3code://app/";

function harness() {
  let main: Electron.BrowserWindow | undefined;
  const removed = vi.fn();
  const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
  const probeStopped = vi.fn(async () => {});
  const childStopped = vi.fn(async () => {});
  const request = vi.fn<ReturnType<typeof openNativeHaloWatch>["request"]>(async () => ({
    status: "signingIn",
  }));
  const session = {} as Electron.Session;
  const verify = vi.fn(async (): Promise<string | undefined> => "/verified/t3-halo-watch");
  const open = vi
    .fn<typeof openNativeHaloWatch>()
    .mockReturnValueOnce({
      ready: Promise.resolve(true),
      isClosed: () => false,
      request,
      stop: probeStopped,
    })
    .mockReturnValue({
      ready: Promise.resolve(true),
      isClosed: () => false,
      request,
      stop: childStopped,
    });
  const boot = (
    overrides: Partial<
      Pick<
        DesktopEnvironment.DesktopEnvironment["Service"],
        "platform" | "isPackaged" | "isDevelopment"
      >
    > = {},
  ) =>
    Layer.effect(
      DesktopHaloWatch,
      make({
        environment: {
          platform: "darwin",
          isPackaged: true,
          isDevelopment: false,
          resourcesPath: "/verified/Resources",
          appRoot: "/verified/Resources/app.asar",
          clientAssetsDir: "/verified/Resources/app.asar/client",
          ...overrides,
        },
        execPath: "/verified/MacOS/G3 Code",
        main: Effect.sync(() => Option.fromNullishOr(main)),
        ipc: DesktopIpc.make(
          {
            handle: (name, handler) => {
              handlers.set(name, handler);
            },
            removeHandler: (name) => {
              handlers.delete(name);
              removed(name);
            },
            on: vi.fn(),
            removeAllListeners: vi.fn(),
          },
          () => Effect.succeed(true),
        ),
        loadSession: () => session,
        verify,
        open,
      }),
    );
  const installWindow = (halo: DesktopHaloWatch["Service"], storage = session) => {
    const grant = Promise.withResolvers<string>();
    const frame = {
      processId: 20,
      routingId: 35,
      send: (name: string, value: string | null) => {
        expect(name).toBe(HALO_WATCH_GRANT_CHANNEL);
        if (value !== null) grant.resolve(value);
      },
    };
    const contents = Object.assign(new NodeEvents.EventEmitter(), {
      id: 7,
      session: storage,
      mainFrame: frame,
      getURL: () => bundledUrl,
    });
    main = {
      isDestroyed: () => false,
      isFocused: () => true,
      webContents: contents,
    } as unknown as Electron.BrowserWindow;
    halo.attach(main);
    const start = () =>
      contents.emit("did-start-navigation", {
        url: bundledUrl,
        isMainFrame: true,
        isSameDocument: false,
      });
    const commit = (served: boolean) => {
      if (served) halo.documentResponse(bundledUrl)?.();
      contents.emit("did-frame-navigate", {}, bundledUrl, -1, "", true, 20, 35);
      contents.emit("did-finish-load");
    };
    const call = (
      key: string,
      operation: object,
      senderFrame = frame,
      sender: { id: number } = contents,
    ) =>
      handlers.get(HALO_WATCH_INVOKE_CHANNEL)?.({ sender, senderFrame }, { grant: key, operation });
    return { start, commit, grant: grant.promise, call, frame };
  };
  return {
    boot,
    installWindow,
    handlers,
    removed,
    probeStopped,
    childStopped,
    request,
    verify,
    open,
  };
}

it.effect.each([
  ["default-off", false, {}],
  ["dev", true, { isDevelopment: true }],
  ["unpackaged", true, { isPackaged: false }],
  ["non-Mac", true, { platform: "linux" as const }],
] as const)("leaves Halo handlers absent for %s", ([_reason, enabled, environment]) => {
  const test = harness();
  return Effect.gen(function* () {
    const halo = yield* DesktopHaloWatch;
    yield* halo.configure(enabled);
    halo.allowBundled();
    const window = test.installWindow(halo);
    window.start();
    window.commit(true);
    expect(halo.configuredSession()).toBeUndefined();
    expect(test.verify).not.toHaveBeenCalled();
    expect(test.handlers.size).toBe(0);
  }).pipe(Effect.provide(test.boot(environment)));
});

it.effect("requires resolved bundled selection, a served document, and its own main frame", () => {
  const test = harness();
  return Effect.gen(function* () {
    const halo = yield* DesktopHaloWatch;
    yield* halo.configure(true);
    expect(test.probeStopped).toHaveBeenCalledOnce();
    expect(halo.selectedSession()).toBeUndefined();
    const unresolved = test.installWindow(halo);
    unresolved.start();
    unresolved.commit(true);
    expect(halo.documentResponse(bundledUrl)).toBeUndefined();
    expect(test.handlers.size).toBe(0);

    halo.allowBundled();
    const custom = test.installWindow(halo, {} as Electron.Session);
    custom.start();
    custom.commit(true);
    expect(halo.documentResponse(bundledUrl)).toBeUndefined();
    expect(test.handlers.size).toBe(0);

    const bundled = test.installWindow(halo);
    bundled.start();
    bundled.commit(false);
    expect(test.handlers.size).toBe(0);
    bundled.start();
    bundled.commit(true);
    const grant = yield* Effect.promise(() => bundled.grant);
    expect(yield* Effect.promise(async () => bundled.call(grant, { operation: "status" }))).toEqual(
      { status: "signedOut" },
    );
    expect(
      yield* Effect.promise(async () =>
        bundled.call(
          grant,
          { operation: "status" },
          {
            ...bundled.frame,
          },
        ),
      ),
    ).toEqual({ status: "unavailable" });
    expect(
      yield* Effect.promise(async () =>
        bundled.call(grant, { operation: "status" }, bundled.frame, { id: 8 }),
      ),
    ).toEqual({ status: "unavailable" });
    expect(test.request).not.toHaveBeenCalled();
  }).pipe(Effect.provide(test.boot()));
});

it.effect(
  "removes the handler and awaits the helper while invalidating in-flight and old-document calls",
  () => {
    const test = harness();
    const readStarted = Promise.withResolvers<void>();
    const read = Promise.withResolvers<{ status: "notFound" }>();
    const stopping = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    test.request.mockResolvedValueOnce({ status: "signingIn" }).mockImplementationOnce(() => {
      readStarted.resolve();
      return read.promise;
    });
    test.childStopped.mockImplementationOnce(async () => {
      stopping.resolve();
      return stopped.promise;
    });
    return Effect.gen(function* () {
      const halo = yield* DesktopHaloWatch;
      yield* halo.configure(true);
      halo.allowBundled();
      const first = test.installWindow(halo);
      first.start();
      first.commit(true);
      const grant = yield* Effect.promise(() => first.grant);
      yield* Effect.promise(async () => first.call(grant, { operation: "signIn" }));
      const pending = first.call(grant, { operation: "readTicket", ticketId: 123 });
      yield* Effect.promise(() => readStarted.promise);
      const revoke = yield* halo.revoke.pipe(Effect.forkChild);
      yield* Effect.promise(() => stopping.promise);
      expect(test.handlers.size).toBe(0);
      expect(test.removed).toHaveBeenLastCalledWith(HALO_WATCH_INVOKE_CHANNEL);
      expect(halo.selectedSession()).toBeUndefined();
      read.resolve({ status: "notFound" });
      expect(yield* Effect.promise(async () => pending)).toEqual({ status: "unavailable" });
      stopped.resolve();
      yield* Fiber.join(revoke);

      halo.allowBundled();
      expect(test.handlers.size).toBe(0);
      const restored = test.installWindow(halo);
      restored.start();
      restored.commit(true);
      const fresh = yield* Effect.promise(() => restored.grant);
      expect(fresh).not.toBe(grant);
      expect(
        yield* Effect.promise(async () => restored.call(grant, { operation: "status" })),
      ).toEqual({ status: "unavailable" });
      expect(
        yield* Effect.promise(async () => restored.call(fresh, { operation: "status" })),
      ).toEqual({ status: "signedOut" });
    }).pipe(Effect.provide(test.boot()));
  },
);

it.effect("clears an active grant and stops the helper when disabled", () => {
  const test = harness();
  return Effect.gen(function* () {
    const halo = yield* DesktopHaloWatch;
    yield* halo.configure(true);
    halo.allowBundled();
    const window = test.installWindow(halo);
    window.start();
    window.commit(true);
    const grant = yield* Effect.promise(() => window.grant);
    yield* Effect.promise(async () => window.call(grant, { operation: "signIn" }));

    yield* halo.disable;
    expect(test.childStopped).toHaveBeenCalledOnce();
    expect(test.handlers.size).toBe(0);
    halo.allowBundled();
    window.start();
    window.commit(true);
    expect(test.handlers.size).toBe(0);
  }).pipe(Effect.provide(test.boot()));
});

it.effect("leaves the capability unconfigured when the package fails signing verification", () => {
  const test = harness();
  test.verify.mockResolvedValueOnce(undefined);
  return Effect.gen(function* () {
    const halo = yield* DesktopHaloWatch;
    yield* halo.configure(true);
    expect(test.verify).toHaveBeenCalledOnce();
    expect(halo.configuredSession()).toBeUndefined();
    expect(test.handlers.size).toBe(0);
    expect(test.probeStopped).not.toHaveBeenCalled();
  }).pipe(Effect.provide(test.boot()));
});

it.effect("leaves the capability unconfigured when the verified helper rejects the peer", () => {
  const test = harness();
  test.open.mockReset().mockReturnValue({
    ready: Promise.resolve(false),
    isClosed: () => true,
    request: test.request,
    stop: test.probeStopped,
  });
  return Effect.gen(function* () {
    const halo = yield* DesktopHaloWatch;
    yield* halo.configure(true);
    expect(halo.configuredSession()).toBeUndefined();
    expect(test.handlers.size).toBe(0);
    expect(test.probeStopped).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(test.boot()));
});
