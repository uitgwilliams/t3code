import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DesktopSnapShotId } from "@t3tools/contracts/ipc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Electron from "electron";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";

vi.mock("electron", async (importOriginal) => ({
  ...(await importOriginal<typeof import("electron")>()),
  session: {
    fromPartition: vi.fn(() => ({
      getUserAgent: vi.fn(() => "Mozilla/5.0 Electron/41.5.0 t3code/1.2.3"),
      setPermissionRequestHandler: vi.fn(),
      setUserAgent: vi.fn(),
    })),
  },
  screen: {
    getAllDisplays: vi.fn(() => [
      {
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
    ]),
    getDisplayMatching: vi.fn(() => ({
      workAreaSize: { width: 1024, height: 1040 },
      workArea: { x: 0, y: 40, width: 1024, height: 1040 },
    })),
  },
}));

const trayHost = vi.hoisted(() => ({ available: true }));
vi.mock("./LinuxTrayHost.ts", async () => {
  const { sync } = await import("effect/Effect");
  return { linuxTrayHostAvailable: sync(() => trayHost.available) };
});

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopPrimaryPaste from "../app/DesktopPrimaryPaste.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { QUIT_SHORTCUT_CHANNEL, SNAP_SHOT_EVENT_CHANNEL } from "../ipc/channels.ts";
import { revealWindow } from "../ipc/methods/window.ts";
import * as DesktopSshPasswordPrompts from "../ssh/DesktopSshPasswordPrompts.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import { QUIT_HOLD_DURATION_MS } from "./QuitHold.ts";
import {
  PASSKEY_BRIDGE_ARGUMENT,
  PRIMARY_PASTE_DISABLED_ARGUMENT,
} from "../preview/GuestProtocol.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeFakeBrowserWindow() {
  const windowListeners = new Map<string, (...args: readonly unknown[]) => void>();
  const webContentsListeners = new Map<string, (...args: readonly unknown[]) => void>();
  let zoomLevel = 0;
  const webContents = {
    id: 1,
    session: {
      setPermissionRequestHandler: vi.fn(),
      availableSpellCheckerLanguages: ["en-GB", "en-US"],
      getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
      setSpellCheckerLanguages: vi.fn(),
      webRequest: {
        onBeforeSendHeaders: vi.fn(),
      },
    },
    copyImageAt: vi.fn(),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    getURL: vi.fn(() => "t3code-dev://app/"),
    getZoomLevel: vi.fn(() => zoomLevel),
    getZoomFactor: vi.fn(() => 1.2 ** zoomLevel),
    setZoomLevel: vi.fn((level: number) => {
      zoomLevel = level;
    }),
    isLoadingMainFrame: vi.fn(() => false),
    navigationHistory: {
      canGoBack: vi.fn(() => true),
      canGoForward: vi.fn(() => true),
      goBack: vi.fn(),
      goForward: vi.fn(),
    },
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      webContentsListeners.set(eventName, listener);
    }),
    once: vi.fn<(eventName: string, listener: (...args: readonly unknown[]) => void) => void>(),
    openDevTools: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    replaceMisspelling: vi.fn(),
    send: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    setIgnoreMenuShortcuts: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    toggleDevTools: vi.fn(),
  };

  // As Electron does: `show` is emitted only when the window was hidden.
  let visible = true;
  const show = () => {
    if (visible) return;
    visible = true;
    windowListeners.get("show")?.();
  };
  const window = {
    close: vi.fn(),
    destroy: vi.fn(),
    focus: vi.fn(),
    getBackgroundColor: vi.fn(() => "#000000"),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    getNormalBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    hide: vi.fn(() => {
      visible = false;
    }),
    isDestroyed: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => visible),
    loadURL: vi.fn<(url: string) => Promise<void>>(() => Promise.resolve()),
    maximize: vi.fn(),
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      const earlier = windowListeners.get(eventName);
      windowListeners.set(eventName, (...args) => {
        earlier?.(...args);
        listener(...args);
      });
    }),
    once: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      windowListeners.set(eventName, listener);
    }),
    removeListener: vi.fn(),
    restore: vi.fn(),
    setBackgroundColor: vi.fn(),
    setAutoHideCursor: vi.fn(),
    setBounds: vi.fn(),
    setFullScreen: vi.fn(),
    setOpacity: vi.fn(),
    setTitle: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    setWindowButtonPosition: vi.fn(),
    show: vi.fn(show),
    showInactive: vi.fn(show),
    unmaximize: vi.fn(),
    webContents,
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    close: window.close,
    destroy: window.destroy,
    hide: window.hide,
    showInactive: window.showInactive,
    getBounds: window.getBounds,
    getNormalBounds: window.getNormalBounds,
    isDestroyed: window.isDestroyed,
    isFullScreen: window.isFullScreen,
    isMaximized: window.isMaximized,
    isMinimized: window.isMinimized,
    loadURL: window.loadURL,
    maximize: window.maximize,
    setBounds: window.setBounds,
    unmaximize: window.unmaximize,
    openDevTools: webContents.openDevTools,
    reload: webContents.reload,
    reloadIgnoringCache: webContents.reloadIgnoringCache,
    toggleDevTools: webContents.toggleDevTools,
    navigationHistory: webContents.navigationHistory,
    setIgnoreMenuShortcuts: webContents.setIgnoreMenuShortcuts,
    send: webContents.send,
    setZoomLevel: webContents.setZoomLevel,
    setWindowButtonPosition: window.setWindowButtonPosition,
    setBackgroundThrottling: webContents.setBackgroundThrottling,
    setAutoHideCursor: window.setAutoHideCursor,
    setFullScreen: window.setFullScreen,
    setOpacity: window.setOpacity,
    webContentsListeners,
    webContentsOnce: webContents.once,
    windowListeners,
  };
}

const layerDesktopClientSettings = Layer.mock(DesktopClientSettings.DesktopClientSettings)({
  get: Effect.succeedNone,
});

const layerElectronApp = Layer.mock(ElectronApp.ElectronApp)({
  preferredSystemLanguages: Effect.succeed(["en-US"]),
  quit: Effect.void,
});

const layerDesktopAssets = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({
    ico: Option.none<string>(),
    icns: Option.none<string>(),
    png: Option.none<string>(),
  }),
  resolveResourcePath: () => Effect.succeed(Option.none<string>()),
} satisfies DesktopAssets.DesktopAssets["Service"]);

const layerDesktopServerExposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.die("unexpected getAdvertisedEndpoints"),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

const layerElectronTheme = (shouldUseDarkColors: Effect.Effect<boolean> = Effect.succeed(false)) =>
  Layer.succeed(ElectronTheme.ElectronTheme, {
    shouldUseDarkColors,
    setSource: () => Effect.void,
    onUpdated: () => Effect.void,
  } satisfies ElectronTheme.ElectronTheme["Service"]);

const layerDesktopEnvironmentFor = (platform: NodeJS.Platform) =>
  DesktopEnvironment.layer({ ...environmentInput, platform }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T3CODE_PORT: "3773",
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
        }),
      ),
    ),
  );

const layerDesktopEnvironment = layerDesktopEnvironmentFor(environmentInput.platform);

const desktopWindowBoundsEquivalence = Schema.toEquivalence(
  DesktopAppSettings.DesktopWindowBoundsSchema,
);

function layerTest(input: {
  shouldUseDarkColors?: Effect.Effect<boolean>;
  readonly window: Electron.BrowserWindow;
  readonly createCount: Ref.Ref<number>;
  readonly mainWindow: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly createdWindowOptions?: Electron.BrowserWindowConstructorOptions[];
  readonly desktopSettings?: DesktopAppSettings.DesktopSettings;
  readonly mainWindowBoundsUpdates?: DesktopAppSettings.DesktopWindowBounds[];
  readonly mainWindowMaximizedUpdates?: boolean[];
  readonly onMonitorsSettings?: (settings: DesktopAppSettings.DesktopSettings) => void;
  readonly beforeMainWindowBoundsUpdate?: (
    bounds: DesktopAppSettings.DesktopWindowBounds,
  ) => Effect.Effect<void>;
  readonly setPreviewMainWindow?: (window: Electron.BrowserWindow) => Effect.Effect<void>;
  readonly destroyAll?: Effect.Effect<void>;
  readonly onWindowCreate?: Effect.Effect<void>;
  readonly openedExternalUrls?: unknown[];
  readonly onCopyText?: (text: string) => Effect.Effect<void>;
  readonly onPopupTemplate?: (input: ElectronMenu.ElectronMenuTemplateInput) => Effect.Effect<void>;
  readonly previewZoomReapplies?: number[];
  readonly onReveal?: (window: Electron.BrowserWindow) => void;
  readonly focusedWindow?: Electron.BrowserWindow;
  readonly fallbackWindow?: Electron.BrowserWindow;
  readonly platform?: NodeJS.Platform;
  readonly appearanceWindows?: ReadonlyArray<{
    readonly window: Electron.BrowserWindow;
    readonly titleBarOverlay: boolean;
    readonly nativeGlass: boolean;
  }>;
  readonly primaryPasteEnabled?: boolean;
  readonly previewPasskeyBridgeEnabled?: boolean;
}) {
  let desktopSettings = input.desktopSettings ?? DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS;
  const layerDesktopAppSettings = Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
    get: Effect.sync(() => desktopSettings),
    getPreferences: Effect.sync(() => desktopSettings),
    awaitHaloWatchDisabled: Effect.never,
    load: Effect.sync(() => desktopSettings),
    setMainWindowBounds: (bounds, isMaximized) =>
      Effect.gen(function* () {
        if (input.beforeMainWindowBoundsUpdate) {
          yield* input.beforeMainWindowBoundsUpdate(bounds);
        }
        const changed =
          desktopSettings.mainWindowBounds === null ||
          !desktopWindowBoundsEquivalence(desktopSettings.mainWindowBounds, bounds) ||
          desktopSettings.mainWindowMaximized !== isMaximized;
        if (changed) {
          desktopSettings = {
            ...desktopSettings,
            mainWindowBounds: bounds,
            mainWindowMaximized: isMaximized,
          };
          input.mainWindowBoundsUpdates?.push(bounds);
          input.mainWindowMaximizedUpdates?.push(isMaximized);
        }
        return { settings: desktopSettings, changed };
      }),
    setMonitorsWindowBounds: (bounds, isMaximized) =>
      Effect.sync(() => {
        desktopSettings = {
          ...desktopSettings,
          monitorsWindowBounds: bounds,
          monitorsWindowMaximized: isMaximized,
        };
        input.onMonitorsSettings?.(desktopSettings);
        return { settings: desktopSettings, changed: true };
      }),
    setMonitorsWindowPoppedOut: (poppedOut) =>
      Effect.sync(() => {
        desktopSettings = { ...desktopSettings, monitorsWindowPoppedOut: poppedOut };
        input.onMonitorsSettings?.(desktopSettings);
        return { settings: desktopSettings, changed: true };
      }),
    setServerExposureMode: () => Effect.die("unexpected server exposure update"),
    setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
    setUpdateChannel: () => Effect.die("unexpected update channel change"),
    setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
    setWslDistro: () => Effect.die("unexpected WSL distro change"),
    setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
    setCustomFrontend: () => Effect.die("unexpected custom frontend change"),
    setLocalEnvironmentEnabled: () => Effect.die("unexpected local environment toggle"),
    applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
    applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
    useWindowsForLaunch: Effect.die("unexpected WSL Windows fallback"),
  } satisfies DesktopAppSettings.DesktopAppSettings["Service"]);

  const layerElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: (options) =>
      Effect.sync(() => {
        input.createdWindowOptions?.push(options);
      }).pipe(
        Effect.andThen(Ref.update(input.createCount, (count) => count + 1)),
        Effect.andThen(input.onWindowCreate ?? Effect.void),
        Effect.as(input.window),
      ),
    main: Ref.get(input.mainWindow),
    currentMainOrFirst: Ref.get(input.mainWindow).pipe(
      Effect.map(Option.orElse(() => Option.fromNullishOr(input.fallbackWindow ?? null))),
    ),
    focusedMainOrFirst:
      input.focusedWindow === undefined
        ? Ref.get(input.mainWindow)
        : Effect.succeedSome(input.focusedWindow),
    setMain: (window) => Ref.set(input.mainWindow, Option.some(window)),
    clearMain: () => Ref.set(input.mainWindow, Option.none()),
    prepareReveal: () => Effect.succeed(false),
    reveal: (window) => Effect.sync(() => input.onReveal?.(window)),
    sendAll: () => Effect.void,
    destroyAll: input.destroyAll ?? Effect.void,
    syncAllAppearance: (sync) =>
      input.appearanceWindows === undefined
        ? sync(input.window, { titleBarOverlay: true, nativeGlass: false })
        : Effect.forEach(
            input.appearanceWindows,
            ({ window, ...appearance }) => sync(window, appearance),
            { discard: true },
          ),
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  const layerDesktopWindow = DesktopWindow.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDesktopAssets,
        Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
          register: () => Effect.void,
          recordMetrics: () => Effect.void,
          shutdown: Effect.void,
          mainRendererGone: Stream.empty,
        }),
        input.platform === undefined
          ? layerDesktopEnvironment
          : layerDesktopEnvironmentFor(input.platform),
        layerDesktopAppSettings,
        layerDesktopClientSettings,
        layerDesktopServerExposure,
        DesktopState.layer,
        layerElectronApp,
        Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor)({ onSimpleEvent: () => Effect.void }),
        Layer.succeed(ElectronMenu.ElectronMenu, {
          pasteAndMatchStyle: Effect.void,
          setApplicationMenu: () => Effect.void,
          showContextMenu: () => Effect.succeedNone,
          popupTemplate: input.onPopupTemplate ?? (() => Effect.void),
        }),
        Layer.succeed(ElectronShell.ElectronShell, {
          openExternal: (url) =>
            Effect.sync(() => {
              input.openedExternalUrls?.push(url);
              return true;
            }),
          openSystemSettings: () => Effect.succeed(true),
          copyText: input.onCopyText ?? (() => Effect.void),
          showItemInFolder: () => Effect.void,
        } satisfies ElectronShell.ElectronShell["Service"]),
        layerElectronTheme(input.shouldUseDarkColors),
        layerElectronWindow,
        Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, {
          enabled: input.primaryPasteEnabled ?? true,
        }),
        Layer.mock(PreviewPasskeys.PreviewPasskeys)({
          bridgeEnabled: input.previewPasskeyBridgeEnabled ?? false,
          installSessionHandlers: () => {},
          attachGuest: () => () => {},
        }),
        Layer.mock(PreviewManager.PreviewManager)({
          getBrowserSession: () => Effect.succeed({} as Electron.Session),
          setMainWindow: input.setPreviewMainWindow ?? (() => Effect.void),
          prepareWebview: () => Effect.void,
          isBrowserPartition: (partition) => partition.startsWith("persist:t3code-preview-"),
          getBrowserPartition: () => Effect.succeed("persist:t3code-preview-test"),
          reapplyZoom: () =>
            Effect.sync(() => {
              input.previewZoomReapplies?.push(input.window.webContents.getZoomLevel());
            }),
        }),
      ),
    ),
    Layer.merge(DesktopState.layer),
  );
  // The IPC reveal asks ElectronWindow itself, not DesktopWindow.
  return Layer.merge(layerDesktopWindow, layerElectronWindow);
}

const captureOne = DesktopSnapShotId.make("11111111-1111-4111-8111-111111111111");
const captureTwo = DesktopSnapShotId.make("22222222-2222-4222-8222-222222222222");

describe("DesktopWindow", () => {
  it.effect("destroys the previous renderer after revocation and before replacing its source", () =>
    Effect.gen(function* () {
      const previous = makeFakeBrowserWindow();
      const replacement = makeFakeBrowserWindow();
      const mainWindow = yield* Ref.make(Option.some(previous.window));
      const createCount = yield* Ref.make(0);
      const revoking = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const order: string[] = [];
      previous.destroy.mockImplementation(() => {
        order.push("destroy");
      });
      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        const switching = yield* desktopWindow
          .replaceMainFrontend(
            Deferred.succeed(revoking, undefined).pipe(Effect.andThen(Deferred.await(release))),
            Effect.sync(() => {
              order.push("switch");
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(revoking);
        assert.deepEqual(order, []);
        assert.equal(yield* Ref.get(createCount), 0);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(switching);
        assert.deepEqual(order, ["destroy", "switch", "create"]);
        assert.equal(Option.getOrUndefined(yield* Ref.get(mainWindow)), replacement.window);
      }).pipe(
        Effect.provide(
          layerTest({
            window: replacement.window,
            createCount,
            mainWindow,
            onWindowCreate: Effect.sync(() => {
              order.push("create");
            }),
          }),
        ),
      );
    }),
  );

  it("restores bounds only when the window fits within a connected display", () => {
    const persistedBounds = { x: 2040, y: 80, width: 1320, height: 880 };
    const displays = [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 2560, height: 1440 },
    ];

    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, displays),
      persistedBounds,
    );
    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, [displays[0]!]),
      DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE,
    );
  });

  it("rejects renderer navigations whose origin only serializes as null", () => {
    for (const applicationUrl of ["t3code://app/", "t3code-dev://app/"]) {
      assert.isTrue(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: `${applicationUrl}threads?id=1#latest`,
        }),
        applicationUrl,
      );
    }
    for (const navigationUrl of [
      "t3code://other/",
      "t3code://app.example/",
      "t3code://app:8080/",
      "t3code://user@other/",
      "t3code:app",
      "t3code-dev://app/",
      "file:///etc/passwd",
      "data:text/html,<p>hi</p>",
      "javascript:alert(1)",
      "about:blank",
      "blob:t3code://app/0b5e2c4a",
    ]) {
      assert.isFalse(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl: "t3code://app/",
          navigationUrl,
        }),
        navigationUrl,
      );
    }
    assert.isFalse(
      DesktopWindow.isSameOriginRendererNavigation({
        applicationUrl: "data:text/html,app",
        navigationUrl: "data:text/html,other",
      }),
    );
  });

  it.effect(
    "opens and reopens the window without backend readiness when local execution is disabled",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          createdWindowOptions: [],
          desktopSettings: {
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: false,
          },
        });
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.createMainIfBackendReady;
          assert.equal(yield* Ref.get(createCount), 1);
          yield* Ref.set(mainWindow, Option.none());
          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(createCount), 2);
          yield* Ref.set(mainWindow, Option.none());
          yield* desktopWindow.dispatchMenuAction("new-thread");
          assert.equal(yield* Ref.get(createCount), 3);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["renderer", "backend"] as const)(
    "reveals the painted boot shell when %s becomes ready first",
    (first) =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const reveal = vi.fn();
        const painted = Promise.withResolvers<void>();
        yield* Effect.gen(function* () {
          const windows = yield* DesktopWindow.DesktopWindow;
          yield* windows.ensureMain;
          assert.equal(fake.loadURL.mock.calls.length, 1);
          yield* windows.activate;
          yield* windows.revealOrCreateMain;
          yield* windows.dispatchMenuAction("open-settings");
          assert.equal(reveal.mock.calls.length, 0);
          if (first === "backend") {
            yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
            assert.equal(reveal.mock.calls.length, 0);
          }
          fake.windowListeners.get("ready-to-show")?.();
          yield* Effect.promise(() => painted.promise);
          assert.equal(reveal.mock.calls.length, 1);
          yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
          assert.equal(yield* Ref.get(createCount), 1);
          assert.equal(reveal.mock.calls.length, 1);
          yield* windows.handleBackendNotReady;
          yield* windows.activate;
          assert.equal(reveal.mock.calls.length, 2);
        }).pipe(
          Effect.provide(
            layerTest({
              window: fake.window,
              createCount,
              mainWindow,
              onReveal: () => {
                reveal();
                painted.resolve();
              },
            }),
          ),
        );
      }),
  );

  it.effect("leaves Cmd+W to the renderer and blocks repeated presses", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const beforeInput = fakeWindow.webContentsListeners.get("before-input-event");
        if (!beforeInput) {
          return yield* Effect.die("before-input-event listener was not registered");
        }

        let prevented = false;
        const event = { preventDefault: () => (prevented = true) };
        const input = {
          type: "keyDown",
          isAutoRepeat: true,
          key: "W",
          meta: true,
          control: false,
          alt: false,
          shift: false,
        };
        beforeInput(event, input);
        assert.isTrue(prevented);

        prevented = false;
        beforeInput(event, { ...input, isAutoRepeat: false });
        assert.isFalse(prevented);

        prevented = false;
        beforeInput(event, { ...input, meta: false });
        assert.isFalse(prevented);

        assert.deepEqual(
          fakeWindow.setIgnoreMenuShortcuts.mock.calls.map(([ignore]) => ignore),
          [true, true, false],
        );
        beforeInput(event, { ...input, key: "r", isAutoRepeat: false });
        assert.isFalse(fakeWindow.setIgnoreMenuShortcuts.mock.lastCall?.[0]);
      }).pipe(Effect.provide(layer));
    }),
  );

  // Chromium hands the main window's zoom level down to embedded preview
  // guests, so every app zoom has to put the preview browser back at its own
  // zoom or zooming the UI drags the previewed page with it.
  it.effect("zooms main with a focused popup and reapplies preview zoom", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const previewZoomReapplies: number[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        previewZoomReapplies,
        focusedWindow: popup.window,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        yield* desktopWindow.zoomMain("out");
        yield* desktopWindow.zoomMain("out");
        yield* desktopWindow.zoomMain("in");
        yield* desktopWindow.zoomMain("reset");

        assert.deepEqual(
          fakeWindow.setZoomLevel.mock.calls.map(([level]) => level),
          [-0.5, -1, -0.5, 0],
        );
        assert.deepEqual(previewZoomReapplies, [-0.5, -1, -0.5, 0]);
        assert.equal(popup.setZoomLevel.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("routes menu commands to the main window even when a popup has focus", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        focusedWindow: popup.window,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        yield* desktopWindow.runMainContentsCommand("reload");
        yield* desktopWindow.runMainContentsCommand("forceReload");
        yield* desktopWindow.runMainContentsCommand("toggleDevTools");
        yield* desktopWindow.dispatchMenuAction("open-settings");

        assert.deepEqual(fakeWindow.send.mock.calls, [["desktop:menu-action", "open-settings"]]);
        assert.equal(popup.send.mock.calls.length, 0);
        assert.equal(fakeWindow.reload.mock.calls.length, 1);
        assert.equal(fakeWindow.reloadIgnoringCache.mock.calls.length, 1);
        assert.equal(fakeWindow.toggleDevTools.mock.calls.length, 1);
        assert.equal(popup.reload.mock.calls.length, 0);
        assert.equal(popup.reloadIgnoringCache.mock.calls.length, 0);
        assert.equal(popup.toggleDevTools.mock.calls.length, 0);

        const openSettingsWhileLoading = Effect.gen(function* () {
          fakeWindow.window.webContents.isLoadingMainFrame = () => true;
          yield* desktopWindow.dispatchMenuAction("open-settings");
          fakeWindow.webContentsOnce.mock.calls.findLast(
            ([name]) => name === "did-finish-load",
          )?.[1]();
        });
        // A reload keeps its page and gets the message; a new window opens at Settings.
        yield* openSettingsWhileLoading;
        assert.equal(fakeWindow.send.mock.calls.length, 2);
        assert.equal(fakeWindow.loadURL.mock.lastCall?.[0], "t3code-dev://app/");
        yield* Ref.set(mainWindow, Option.none());
        yield* openSettingsWhileLoading;
        assert.equal(fakeWindow.send.mock.calls.length, 2);
        assert.equal(fakeWindow.loadURL.mock.lastCall?.[0], "t3code-dev://app/#/settings");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not open main or splash windows once quitting has started", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      yield* Effect.gen(function* () {
        const windows = yield* DesktopWindow.DesktopWindow;
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);

        yield* windows.showConnectingSplash;
        yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
        yield* windows.activate;
        yield* windows.dispatchMenuAction("open-settings");
        for (const creation of [
          windows.createMain,
          windows.ensureMain,
          windows.revealOrCreateMain,
        ]) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(creation)));
        }

        assert.equal(yield* Ref.get(createCount), 0);
        assert.isTrue(Option.isNone(yield* Ref.get(mainWindow)));
        assert.equal(fake.send.mock.calls.length, 0);
      }).pipe(Effect.provide(layerTest({ window: fake.window, createCount, mainWindow })));
    }),
  );

  it.effect("persists normal bounds and state for a maximized window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.isMaximized.mockReturnValue(true);
      fakeWindow.getBounds.mockReturnValue({ x: 0, y: 0, width: 1920, height: 1080 });
      fakeWindow.getNormalBounds.mockReturnValue({ x: 220, y: 140, width: 1380, height: 920 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const mainWindowMaximizedUpdates: boolean[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        mainWindowMaximizedUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        if (!close) {
          return yield* Effect.die("window close listener was not registered");
        }
        close();
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 220, y: 140, width: 1380, height: 920 }]);
        assert.deepEqual(mainWindowMaximizedUpdates, [true]);
        assert.equal(fakeWindow.getNormalBounds.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([{ normal: "on display 1", width: 1920, height: 1080, x: 220 }])(
    "persists bounds on the display a maximized window was moved to ($width x $height, normal $normal)",
    ({ width, height, x }) =>
      Effect.gen(function* () {
        const displayOne = { x: 0, y: 0, width: 1920, height: 1080 };
        const displayTwo = { x: 1920, y: 0, width, height };
        const getAllDisplays = vi.mocked(Electron.screen.getAllDisplays);
        getAllDisplays.mockReturnValue([
          { bounds: displayOne, workArea: displayOne },
          { bounds: displayTwo, workArea: displayTwo },
        ] as unknown as Electron.Display[]);
        const fakeWindow = makeFakeBrowserWindow();
        fakeWindow.isMaximized.mockReturnValue(true);
        fakeWindow.getBounds.mockReturnValue(displayTwo);
        fakeWindow.getNormalBounds.mockReturnValue({ x, y: 140, width: 1380, height: 920 });
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
        const mainWindowMaximizedUpdates: boolean[] = [];
        const layer = layerTest({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          mainWindowBoundsUpdates,
          mainWindowMaximizedUpdates,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const move = fakeWindow.windowListeners.get("move");
          if (!move) {
            return yield* Effect.die("window move listener was not registered");
          }
          move();
          yield* TestClock.adjust(500);
          yield* Effect.promise(() => Promise.resolve());

          const persisted = mainWindowBoundsUpdates.at(-1);
          assert.isDefined(persisted, "maximized window bounds were not persisted");
          const persistedDisplay = [displayOne, displayTwo].findIndex(
            (display) =>
              persisted.x >= display.x &&
              persisted.y >= display.y &&
              persisted.x + persisted.width <= display.x + display.width &&
              persisted.y + persisted.height <= display.y + display.height,
          );
          assert.equal(
            persistedDisplay,
            1,
            `window maximized on display 2 persisted bounds ${JSON.stringify(persisted)}, which restore on display ${persistedDisplay + 1}`,
          );
          assert.deepEqual(mainWindowMaximizedUpdates, [true]);
        }).pipe(
          Effect.provide(layer),
          Effect.ensuring(Effect.sync(() => getAllDisplays.mockReset())),
        );
      }),
  );

  it.effect.each([
    { closeToTray: true, quitting: false, sessionEnding: false, expectHidden: true },
    { closeToTray: false, quitting: false, sessionEnding: false, expectHidden: false },
    { closeToTray: true, quitting: true, sessionEnding: false, expectHidden: false },
    { closeToTray: true, quitting: false, sessionEnding: true, expectHidden: false },
  ] as const)(
    "hides instead of closing only while the tray owns the app (closeToTray=$closeToTray quitting=$quitting sessionEnding=$sessionEnding)",
    ({ closeToTray, quitting, sessionEnding, expectHidden }) =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          const state = yield* DesktopState.DesktopState;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
          // Quitting before creation blocks the window; flip the refs after it exists.
          yield* Ref.set(state.closeToTray, closeToTray);
          yield* Ref.set(state.quitting, quitting);

          const close = fakeWindow.windowListeners.get("close");
          const sessionEnd = fakeWindow.windowListeners.get("session-end");
          if (!close) {
            return yield* Effect.die("window lifecycle listeners were not registered");
          }
          fakeWindow.windowListeners.get("query-session-end")?.();
          if (sessionEnding) sessionEnd?.();
          const preventDefault = vi.fn();
          close({ preventDefault });
          yield* Effect.promise(() => Promise.resolve());

          assert.equal(preventDefault.mock.calls.length, expectHidden ? 1 : 0);
          assert.equal(fakeWindow.hide.mock.calls.length, expectHidden ? 1 : 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([{ available: true }, { available: false }] as const)(
    "on Linux, closing to the tray never hides the window without a tray host (available=$available)",
    ({ available }) =>
      Effect.gen(function* () {
        trayHost.available = available;
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          platform: "linux",
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          const state = yield* DesktopState.DesktopState;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
          yield* Ref.set(state.closeToTray, true);

          const close = fakeWindow.windowListeners.get("close");
          if (!close) return yield* Effect.die("the close listener was not registered");
          close({ preventDefault: vi.fn() });
          assert.equal(fakeWindow.hide.mock.calls.length, available ? 1 : 0);
          assert.equal(fakeWindow.close.mock.calls.length, available ? 0 : 1);

          // Electron emits close again for the window.close() above; that one must go through.
          const preventDefault = vi.fn();
          close({ preventDefault });
          assert.equal(preventDefault.mock.calls.length, available ? 1 : 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "brings the window back after the renderer dies more often than the reload budget",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const renderProcessGone = fakeWindow.webContentsListeners.get("render-process-gone");
          if (!renderProcessGone) {
            return yield* Effect.die("render-process-gone listener was not registered");
          }
          for (let crash = 1; crash <= 4; crash++) {
            const loadsBefore = fakeWindow.loadURL.mock.calls.length;
            renderProcessGone({}, { reason: "oom", exitCode: -536870904 });
            yield* TestClock.adjust(crash < 4 ? 1_000 : 60_000);
            yield* Effect.promise(() => Promise.resolve());
            assert.isAbove(
              fakeWindow.loadURL.mock.calls.length,
              loadsBefore,
              `window shows nothing after renderer crash ${crash}`,
            );
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    {
      primaryPasteEnabled: false,
      expected: [PASSKEY_BRIDGE_ARGUMENT, PRIMARY_PASTE_DISABLED_ARGUMENT],
    },
  ])(
    "isolates preview guests and passes them the primary-paste setting (enabled: $primaryPasteEnabled)",
    ({ primaryPasteEnabled, expected }) =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const layer = layerTest({
          window: fakeWindow.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
          primaryPasteEnabled,
          previewPasskeyBridgeEnabled: true,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const willAttachWebview = fakeWindow.webContentsListeners.get("will-attach-webview");
          if (!willAttachWebview) {
            return yield* Effect.die("will-attach-webview listener was not registered");
          }
          const webPreferences: Electron.WebPreferences = { preload: "/repo/elsewhere/other.cjs" };
          willAttachWebview({ preventDefault: () => {} }, webPreferences, {
            partition: "persist:t3code-preview-test",
          });

          assert.deepEqual(webPreferences.additionalArguments, expected);
          assert.isTrue(webPreferences.contextIsolation);
          assert.equal(webPreferences.zoomMode, "isolated");
          assert.equal(
            webPreferences.preload,
            "/repo/apps/desktop/dist-electron/preview-pick-preload.cjs",
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("opens safe off-origin renderer navigations in the system browser", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const willNavigate = fakeWindow.webContentsListeners.get("will-navigate");
        if (!willNavigate) {
          return yield* Effect.die("will-navigate listener was not registered");
        }
        for (const [url, expectedPrevented] of [
          ["t3code-dev://app/threads?id=1#latest", false],
          ["t3code-dev://other/", true],
          ["t3code://app/", true],
        ] as const) {
          const preventDefault = vi.fn();
          willNavigate({ preventDefault }, url);
          assert.equal(preventDefault.mock.calls.length, expectedPrevented ? 1 : 0, url);
        }
        assert.deepEqual(openedExternalUrls, []);

        let prevented = false;
        willNavigate(
          {
            preventDefault: () => {
              prevented = true;
            },
          },
          "https://accounts.microsoft.com/oauth",
        );
        yield* Effect.promise(() => Promise.resolve());

        assert.isTrue(prevented);
        assert.deepEqual(openedExternalUrls, ["https://accounts.microsoft.com/oauth"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("opens only web links from popups and declines external-protocol navigations", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const openHandler = vi.mocked(fakeWindow.window.webContents.setWindowOpenHandler).mock
          .lastCall?.[0];
        if (!openHandler) {
          return yield* Effect.die("window open handler was not registered");
        }
        for (const url of [
          "vscode://file/home/user/project/readme.md",
          "vscode://vscode-remote/ssh-remote+remote.example/home/user/project",
          "zed://ssh/remote.example/home/user/project",
          "jetbrains://gateway/ssh/environment?h=remote.example",
          "grokbot://app/v1/prompt?text=hi",
          "https://example.com/docs",
        ]) {
          assert.deepEqual(
            openHandler({ url } as Electron.HandlerDetails),
            { action: "deny" },
            url,
          );
        }
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(openedExternalUrls, ["https://example.com/docs"]);

        // A thread pop-out needs a ticket for its exact name, and a ticket buys one window.
        const popout = {
          url: "about:blank",
          frameName: "t3-thread-popout:1",
        } as Electron.HandlerDetails;
        assert.deepEqual(openHandler(popout), { action: "deny" });
        yield* desktopWindow.allowThreadPopout("t3-thread-popout:1");
        assert.deepEqual(openHandler({ ...popout, frameName: "other" }), { action: "deny" });
        const admitted = openHandler(popout);
        assert.strictEqual(admitted.action, "allow");
        // It has the main window's title bar, and fits a display narrower than its default size.
        const options =
          admitted.action === "allow" ? admitted.overrideBrowserWindowOptions : undefined;
        assert.deepEqual(
          [options?.width, options?.height, options?.titleBarStyle],
          [1024, 800, "hiddenInset"],
        );
        assert.deepEqual(openHandler(popout), { action: "deny" });

        const answerPermission = vi.mocked(
          fakeWindow.window.webContents.session.setPermissionRequestHandler,
        ).mock.lastCall?.[0];
        if (!answerPermission) {
          return yield* Effect.die("permission request handler was not registered");
        }
        const answers = (["openExternal", "media"] as const).map((permission) => {
          const callback = vi.fn();
          answerPermission(fakeWindow.window.webContents, permission, callback, {
            isMainFrame: false,
            requestingUrl: "http://127.0.0.1:3773/api/assets/token/page.html",
          });
          return callback.mock.lastCall?.[0];
        });
        assert.deepEqual(answers, [false, true]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("delivers capture completion and late errors without taking focus back", () =>
    Effect.gen(function* () {
      const operations: Array<string> = [];
      let foreground = "Discord";
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.send.mockImplementation(() => {
        operations.push("send");
      });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        onReveal: () => {
          foreground = "G3 Code";
          operations.push("reveal");
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        fakeWindow.windowListeners.get("ready-to-show")?.();
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        operations.length = 0;
        foreground = "Discord";
        yield* desktopWindow.dispatchSnapShotEvent({ type: "started", id: captureOne });
        assert.equal(foreground, "G3 Code");
        foreground = "Explorer";
        yield* desktopWindow.dispatchSnapShotEvent({ type: "ready", id: captureOne });
        yield* desktopWindow.dispatchSnapShotEvent({ type: "failed", id: captureTwo });

        assert.equal(foreground, "Explorer");
        assert.deepEqual(operations, ["send", "reveal", "send", "send"]);
        assert.deepEqual(fakeWindow.send.mock.calls, [
          [SNAP_SHOT_EVENT_CHANNEL, { type: "started", id: captureOne }],
          [SNAP_SHOT_EVENT_CHANNEL, { type: "ready", id: captureOne }],
          [SNAP_SHOT_EVENT_CHANNEL, { type: "failed", id: captureTwo }],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    { platform: "linux" as const, expectedHeight: 52 },
    { platform: "win32" as const, expectedHeight: 40 },
  ])(
    "sets titleBarOverlay height to $expectedHeight on $platform",
    ({ platform, expectedHeight }) =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createdWindowOptions: Array<Electron.BrowserWindowConstructorOptions> = [];
        const layer = layerTest({
          window: fakeWindow.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
          platform,
          createdWindowOptions,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.createMain;
        }).pipe(Effect.provide(layer));

        assert.equal(createdWindowOptions.length, 1);
        const overlay = createdWindowOptions[0]?.titleBarOverlay;
        assert.isObject(overlay);
        if (typeof overlay === "object") {
          assert.equal(overlay.height, expectedHeight);
        }
      }),
  );

  it.effect("conceals pop-out windows with the main window during hold-to-quit", () =>
    Effect.gen(function* () {
      vi.useFakeTimers();
      const fakeWindow = makeFakeBrowserWindow();
      const popout = makeFakeBrowserWindow();
      const layer = layerTest({
        window: fakeWindow.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const didCreateWindow = fakeWindow.webContentsListeners.get("did-create-window");
        if (!didCreateWindow) {
          return yield* Effect.die("did-create-window listener was not registered");
        }
        didCreateWindow(popout.window, { frameName: "t3-thread-popout:1" });

        const popoutBeforeInput = popout.webContentsListeners.get("before-input-event");
        if (!popoutBeforeInput) {
          return yield* Effect.die("popout before-input-event listener was not registered");
        }

        const keyDown = {
          type: "keyDown",
          key: "q",
          code: "KeyQ",
          meta: true,
          control: false,
          alt: false,
          shift: false,
          isAutoRepeat: false,
        };
        popoutBeforeInput({ preventDefault: vi.fn() }, keyDown);
        yield* Effect.promise(() => Promise.resolve());
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(fakeWindow.send.mock.calls, [
          [QUIT_SHORTCUT_CHANNEL, { state: "down", mode: "hold" }],
        ]);

        vi.advanceTimersByTime(QUIT_HOLD_DURATION_MS);
        popoutBeforeInput({ preventDefault: vi.fn() }, { ...keyDown, isAutoRepeat: true });

        assert.deepEqual(fakeWindow.setOpacity.mock.calls, [[0]]);
        assert.deepEqual(popout.setOpacity.mock.calls, [[0]]);
      }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(() => vi.useRealTimers())));
    }),
  );

  it.effect("opens the Monitors pop-out once per allow, and sends its links outside", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popout = makeFakeBrowserWindow();
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const openHandler = vi.mocked(fakeWindow.window.webContents.setWindowOpenHandler).mock
          .lastCall?.[0];
        const didCreateWindow = fakeWindow.webContentsListeners.get("did-create-window");
        if (!openHandler || !didCreateWindow) {
          return yield* Effect.die("window open handlers were not registered");
        }
        const request = {
          url: "about:blank",
          frameName: "t3-monitors-popout:1",
        } as Electron.HandlerDetails;
        assert.strictEqual(openHandler(request).action, "deny");
        yield* desktopWindow.allowThreadPopout(request.frameName);
        assert.strictEqual(openHandler(request).action, "allow");
        assert.strictEqual(openHandler(request).action, "deny");

        didCreateWindow(popout.window, { frameName: request.frameName });
        const linkHandler = vi.mocked(popout.window.webContents.setWindowOpenHandler).mock
          .lastCall?.[0];
        if (!linkHandler) return yield* Effect.die("pop-out link handler was not registered");
        const url = "https://example.com/runs/1";
        assert.deepEqual(linkHandler({ url } as Electron.HandlerDetails), { action: "deny" });
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(openedExternalUrls, [url]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("handles the quit shortcut only from a focused Browser page", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const layer = layerTest({
        window: fakeWindow.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const didAttachWebview = fakeWindow.webContentsListeners.get("did-attach-webview");
        if (!didAttachWebview) {
          return yield* Effect.die("did-attach-webview listener was not registered");
        }
        const guestListeners = new Map<string, (...args: readonly unknown[]) => void>();
        let focused = false;
        const guest = {
          focusedFrame: {},
          isFocused: () => focused,
          on: (eventName: string, listener: (...args: readonly unknown[]) => void) => {
            guestListeners.set(eventName, listener);
          },
        };
        didAttachWebview({}, guest);
        const guestBeforeInput = guestListeners.get("before-input-event");
        if (!guestBeforeInput) {
          return yield* Effect.die("guest before-input-event listener was not registered");
        }

        const keyDown = {
          type: "keyDown",
          key: "q",
          code: "KeyQ",
          meta: true,
          control: false,
          alt: false,
          shift: false,
          isAutoRepeat: false,
        };
        const unfocusedEvent = { preventDefault: vi.fn() };
        guestBeforeInput(unfocusedEvent, keyDown);
        assert.equal(unfocusedEvent.preventDefault.mock.calls.length, 0);

        focused = true;
        const focusedEvent = { preventDefault: vi.fn() };
        guestBeforeInput(focusedEvent, keyDown);
        assert.equal(focusedEvent.preventDefault.mock.calls.length, 1);
        yield* Effect.promise(() => Promise.resolve());
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(fakeWindow.send.mock.calls, [
          [QUIT_SHORTCUT_CHANNEL, { state: "down", mode: "hold" }],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "returns restored Windows windows and pop-outs to their previous display only while it is connected",
    () =>
      Effect.gen(function* () {
        const displayOne = { x: 0, y: 0, width: 1920, height: 1080 };
        const displayTwo = { x: 1920, y: 0, width: 1920, height: 1080 };
        const getAllDisplays = vi.mocked(Electron.screen.getAllDisplays);
        const mainWindow = makeFakeBrowserWindow();
        const popout = makeFakeBrowserWindow();
        const displayTwoNormalBounds = { x: 2330, y: 126, width: 1100, height: 780 };

        const layer = layerTest({
          window: mainWindow.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
          platform: "win32",
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const didCreateWindow = mainWindow.webContentsListeners.get("did-create-window");
          if (!didCreateWindow) {
            return yield* Effect.die("did-create-window listener was not registered");
          }
          didCreateWindow(popout.window, { frameName: "t3-thread-popout:1" });

          const afterRestoreEvent = Effect.callback<void>((resume) => {
            setImmediate(() => resume(Effect.void));
          });

          for (const fakeWindow of [mainWindow, popout]) {
            getAllDisplays.mockReturnValue([
              { bounds: displayOne, workArea: displayOne },
              { bounds: displayTwo, workArea: displayTwo },
            ] as unknown as Electron.Display[]);
            fakeWindow.isMaximized.mockReturnValue(true);
            fakeWindow.getBounds.mockReturnValue(displayTwo);
            fakeWindow.getNormalBounds.mockReturnValue(displayTwoNormalBounds);

            const move = fakeWindow.windowListeners.get("move");
            const minimize = fakeWindow.windowListeners.get("minimize");
            const restore = fakeWindow.windowListeners.get("restore");
            if (!move || !minimize || !restore) {
              return yield* Effect.die("expected move, minimize, and restore listeners");
            }

            move();
            fakeWindow.isMinimized.mockReturnValue(true);
            fakeWindow.getBounds.mockReturnValue({ x: -32000, y: -32000, width: 160, height: 28 });
            minimize();

            // Electron can emit move on the primary display before emitting restore.
            fakeWindow.isMinimized.mockReturnValue(false);
            fakeWindow.getBounds.mockReturnValue(displayOne);
            move();
            restore();
            assert.equal(fakeWindow.setBounds.mock.calls.length, 0);
            yield* afterRestoreEvent;

            assert.equal(fakeWindow.unmaximize.mock.calls.length, 1);
            assert.deepEqual(fakeWindow.setBounds.mock.calls, [[displayTwoNormalBounds]]);
            assert.equal(fakeWindow.maximize.mock.calls.length, 1);
            assert.isBelow(
              fakeWindow.unmaximize.mock.invocationCallOrder[0]!,
              fakeWindow.setBounds.mock.invocationCallOrder[0]!,
            );
            assert.isBelow(
              fakeWindow.setBounds.mock.invocationCallOrder[0]!,
              fakeWindow.maximize.mock.invocationCallOrder[0]!,
            );

            fakeWindow.getBounds.mockReturnValue(displayTwo);
            move();
            fakeWindow.isMinimized.mockReturnValue(true);
            minimize();
            getAllDisplays.mockReturnValue([
              { bounds: displayOne, workArea: displayOne },
            ] as unknown as Electron.Display[]);
            fakeWindow.isMinimized.mockReturnValue(false);
            fakeWindow.getBounds.mockReturnValue(displayOne);
            restore();
            yield* afterRestoreEvent;

            assert.equal(fakeWindow.setBounds.mock.calls.length, 1);
          }
        }).pipe(
          Effect.provide(layer),
          Effect.ensuring(Effect.sync(() => getAllDisplays.mockReset())),
        );
      }),
  );
});

const settle = Effect.promise(() => Promise.resolve());

/** Emits `closed` and runs the destroy of a hidden main window that it defers. */
function emitClosed(window: ReturnType<typeof makeFakeBrowserWindow>) {
  vi.useFakeTimers({ toFake: ["setImmediate"] });
  try {
    window.windowListeners.get("closed")?.();
    vi.runAllTimers();
  } finally {
    vi.useRealTimers();
  }
}

const primaryDisplay = { x: 0, y: 0, width: 1920, height: 1080 };
const secondDisplay = { x: 1920, y: 0, width: 2560, height: 1440 };

const connectDisplays = (...displays: (typeof primaryDisplay)[]) =>
  vi
    .mocked(Electron.screen.getAllDisplays)
    .mockReturnValue(displays.map((bounds) => ({ bounds })) as unknown as Electron.Display[]);

const monitorsScenario = Effect.fnUntraced(function* (
  options: {
    readonly settings?: Partial<DesktopAppSettings.DesktopSettings>;
    readonly platform?: NodeJS.Platform;
  } = {},
) {
  connectDisplays(primaryDisplay);
  const main = makeFakeBrowserWindow();
  let stored: DesktopAppSettings.DesktopSettings = {
    ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
    ...options.settings,
  };
  const layer = layerTest({
    window: main.window,
    createCount: yield* Ref.make(0),
    mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
    desktopSettings: stored,
    onMonitorsSettings: (settings) => {
      stored = settings;
    },
    // As ElectronWindow.reveal does: show() only when hidden, then always focus().
    onReveal: (window) => {
      if (!window.isVisible()) window.show();
      window.focus();
    },
    ...(options.platform ? { platform: options.platform } : {}),
  });

  // Runs the Electron side of `window.open(about:blank, name)` for an allowed name.
  const open = (name: string, at?: DesktopAppSettings.DesktopWindowBounds) => {
    const openHandler = vi.mocked(main.window.webContents.setWindowOpenHandler).mock.lastCall![0];
    const response = openHandler({
      url: "about:blank",
      frameName: name,
    } as Electron.HandlerDetails);
    const popout = makeFakeBrowserWindow();
    if (at) {
      popout.getBounds.mockReturnValue(at);
      popout.getNormalBounds.mockReturnValue(at);
    }
    main.webContentsListeners.get("did-create-window")!(popout.window, { frameName: name });
    return {
      popout,
      options: response.action === "allow" ? response.overrideBrowserWindowOptions : undefined,
    };
  };
  const emit = (window: ReturnType<typeof makeFakeBrowserWindow>, event: string) => {
    const preventDefault = vi.fn();
    window.windowListeners.get(event)?.({ preventDefault });
    return preventDefault;
  };

  return { main, layer, open, emit, settings: () => stored };
});

const startMain = Effect.gen(function* () {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
  return desktopWindow;
});

describe("DesktopWindow Monitors pop-out", () => {
  it.effect("saves the window's place after it settles, apart from the main window's", () =>
    Effect.gen(function* () {
      const { layer, open, emit, settings } = yield* monitorsScenario();
      yield* Effect.gen(function* () {
        const desktopWindow = yield* startMain;
        yield* desktopWindow.allowThreadPopout("t3-monitors-popout:1");
        const { popout } = open("t3-monitors-popout:1");

        popout.getBounds.mockReturnValue({ x: 40, y: 60, width: 900, height: 700 });
        emit(popout, "move");
        assert.isNull(settings().monitorsWindowBounds);
        yield* TestClock.adjust(500);
        assert.deepEqual(settings().monitorsWindowBounds, {
          x: 40,
          y: 60,
          width: 900,
          height: 700,
        });
        assert.isNull(settings().mainWindowBounds);

        popout.isMaximized.mockReturnValue(true);
        popout.getNormalBounds.mockReturnValue({ x: 50, y: 60, width: 900, height: 700 });
        emit(popout, "maximize");
        yield* TestClock.adjust(500);
        assert.isTrue(settings().monitorsWindowMaximized);
        assert.equal(settings().monitorsWindowBounds?.x, 50);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["close", "quit"] as const)("flushes the window's place on %s", (path) =>
    Effect.gen(function* () {
      const { layer, open, emit, settings } = yield* monitorsScenario();
      yield* Effect.gen(function* () {
        const desktopWindow = yield* startMain;
        yield* desktopWindow.allowThreadPopout("t3-monitors-popout:1");
        const { popout } = open("t3-monitors-popout:1");
        popout.getBounds.mockReturnValue({ x: 40, y: 60, width: 900, height: 700 });
        emit(popout, "move");

        if (path === "close") emit(popout, "close");
        else yield* desktopWindow.flushMainWindowBounds;
        yield* settle;

        assert.equal(settings().monitorsWindowBounds?.x, 40);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("opens where it was left, and leaves thread pop-outs at their fixed size", () =>
    Effect.gen(function* () {
      const saved = { x: 100, y: 120, width: 600, height: 500 };
      const { layer, open } = yield* monitorsScenario({
        settings: { monitorsWindowBounds: saved },
      });
      yield* Effect.gen(function* () {
        const desktopWindow = yield* startMain;
        yield* desktopWindow.allowThreadPopout("t3-monitors-popout:7");
        const monitors = open("t3-monitors-popout:7");
        assert.include(monitors.options, saved);
        assert.equal(monitors.popout.maximize.mock.calls.length, 0);

        yield* desktopWindow.allowThreadPopout("thread:1");
        const thread = open("thread:1");
        assert.include(thread.options, { width: 1024, height: 800 });
        assert.notProperty(thread.options, "x");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("maximizes again a window that was left maximized", () =>
    Effect.gen(function* () {
      const { layer, open } = yield* monitorsScenario({
        settings: {
          monitorsWindowBounds: { x: 100, y: 120, width: 600, height: 500 },
          monitorsWindowMaximized: true,
        },
      });
      yield* Effect.gen(function* () {
        const desktopWindow = yield* startMain;
        yield* desktopWindow.allowThreadPopout("t3-monitors-popout:1");
        assert.equal(open("t3-monitors-popout:1").popout.maximize.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    {
      name: "on a connected second display",
      saved: { x: 2000, y: 100, width: 900, height: 700 },
      displays: [primaryDisplay, secondDisplay],
      expected: { x: 2000, y: 100, width: 900, height: 700 },
    },
    {
      name: "on a display that is gone",
      saved: { x: 2000, y: 100, width: 900, height: 700 },
      displays: [primaryDisplay],
      expected: { x: 62, y: 210, width: 900, height: 700 },
    },
    {
      name: "too big for any display",
      saved: { x: 0, y: 0, width: 3000, height: 2000 },
      displays: [primaryDisplay],
      expected: { x: 0, y: 40, width: 1024, height: 1040 },
    },
  ])("places a window saved $name", ({ saved, displays, expected }) =>
    Effect.gen(function* () {
      const { layer, open, emit, settings } = yield* monitorsScenario({
        settings: { monitorsWindowBounds: saved },
      });
      connectDisplays(...displays);
      yield* Effect.gen(function* () {
        const desktopWindow = yield* startMain;
        yield* desktopWindow.allowThreadPopout("t3-monitors-popout:1");
        const { popout, options } = open("t3-monitors-popout:1", expected);
        assert.include(options, expected);

        // Being placed elsewhere must not overwrite the saved spot until the user moves it.
        emit(popout, "resize");
        yield* TestClock.adjust(500);
        assert.deepEqual(settings().monitorsWindowBounds, saved);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("uses the default size when nothing was saved", () =>
    Effect.gen(function* () {
      const { layer, open } = yield* monitorsScenario();
      yield* Effect.gen(function* () {
        const desktopWindow = yield* startMain;
        yield* desktopWindow.allowThreadPopout("t3-monitors-popout:1");
        const { options } = open("t3-monitors-popout:1");
        assert.include(options, { width: 1024, height: 800 });
        assert.notProperty(options, "x");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("remembers the window across destroy, reload and quit, but not a close", () =>
    Effect.gen(function* () {
      const { main, layer, open, emit, settings } = yield* monitorsScenario();
      yield* Effect.gen(function* () {
        const desktopWindow = yield* startMain;
        const state = yield* DesktopState.DesktopState;
        const openMonitors = Effect.fnUntraced(function* () {
          yield* desktopWindow.allowThreadPopout("t3-monitors-popout:1");
          return open("t3-monitors-popout:1").popout;
        });

        const reloaded = yield* openMonitors();
        assert.isTrue(settings().monitorsWindowPoppedOut);
        main.webContentsListeners.get("did-navigate")!();
        assert.equal(reloaded.destroy.mock.calls.length, 1);
        // What `destroy()` emits.
        emitClosed(reloaded);
        yield* settle;
        assert.isTrue(settings().monitorsWindowPoppedOut);

        const quit = yield* openMonitors();
        yield* Ref.set(state.quitting, true);
        emit(quit, "close");
        yield* settle;
        assert.isTrue(settings().monitorsWindowPoppedOut);
        yield* Ref.set(state.quitting, false);

        const closed = yield* openMonitors();
        emit(closed, "close");
        yield* settle;
        assert.isFalse(settings().monitorsWindowPoppedOut);

        yield* openMonitors();
        yield* desktopWindow.forgetMonitorsPopout;
        assert.isFalse(settings().monitorsWindowPoppedOut);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([false, true])("restores without taking focus, maximized %s", (maximized) =>
    Effect.gen(function* () {
      const { layer, open } = yield* monitorsScenario({
        settings: {
          monitorsWindowPoppedOut: true,
          monitorsWindowBounds: { x: 100, y: 120, width: 600, height: 500 },
          monitorsWindowMaximized: maximized,
        },
      });
      yield* Effect.gen(function* () {
        const desktopWindow = yield* startMain;
        assert.isFalse(yield* desktopWindow.allowMonitorsPopoutRestore("thread:1"));
        assert.isTrue(yield* desktopWindow.allowMonitorsPopoutRestore("t3-monitors-popout:1"));
        const { popout, options } = open("t3-monitors-popout:1");
        assert.include(options, { show: false, x: 100, y: 120 });
        assert.equal(popout.maximize.mock.calls.length, maximized ? 1 : 0);
        assert.equal(popout.showInactive.mock.calls.length, maximized ? 0 : 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("restores nothing when the window was closed", () =>
    Effect.gen(function* () {
      const { layer, open } = yield* monitorsScenario();
      yield* Effect.gen(function* () {
        const desktopWindow = yield* startMain;
        assert.isFalse(yield* desktopWindow.allowMonitorsPopoutRestore("t3-monitors-popout:1"));
        assert.isUndefined(open("t3-monitors-popout:1").options);
      }).pipe(Effect.provide(layer));
    }),
  );

  const withMonitorsAndThread = Effect.fnUntraced(function* (platform?: NodeJS.Platform) {
    const scenario = yield* monitorsScenario(platform ? { platform } : {});
    const openBoth = Effect.gen(function* () {
      const desktopWindow = yield* startMain;
      yield* desktopWindow.allowThreadPopout("t3-monitors-popout:1");
      const monitors = scenario.open("t3-monitors-popout:1").popout;
      yield* desktopWindow.allowThreadPopout("thread:1");
      return { desktopWindow, monitors, thread: scenario.open("thread:1").popout };
    });
    return { ...scenario, openBoth };
  });

  it.effect("hides the main window on macOS, and closes it with the pop-out", () =>
    Effect.gen(function* () {
      const { main, layer, emit, openBoth } = yield* withMonitorsAndThread();
      yield* Effect.gen(function* () {
        const { monitors, thread } = yield* openBoth;
        assert.equal(emit(main, "close").mock.calls.length, 1);
        assert.equal(main.hide.mock.calls.length, 1);
        assert.equal(thread.close.mock.calls.length, 1);
        assert.equal(monitors.close.mock.calls.length, 0);

        emitClosed(monitors);
        assert.equal(main.destroy.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps a main window that was shown again when the pop-out closes", () =>
    Effect.gen(function* () {
      const { main, layer, emit, openBoth } = yield* withMonitorsAndThread();
      yield* Effect.gen(function* () {
        const { monitors } = yield* openBoth;
        emit(main, "close");
        emit(main, "show");
        emitClosed(monitors);
        assert.equal(main.destroy.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("leaves full screen before it hides the main window", () =>
    Effect.gen(function* () {
      const { main, layer, emit, openBoth } = yield* withMonitorsAndThread();
      yield* Effect.gen(function* () {
        yield* openBoth;
        main.isFullScreen.mockReturnValue(true);
        emit(main, "close");
        assert.deepEqual(main.setFullScreen.mock.calls, [[false]]);
        assert.equal(main.hide.mock.calls.length, 0);
        emit(main, "leave-full-screen");
        assert.equal(main.hide.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["the Dock icon", "a page's reveal request"] as const)(
    "keeps a main window revealed by %s while it was still leaving full screen",
    (path) =>
      Effect.gen(function* () {
        const { main, layer, emit, openBoth } = yield* withMonitorsAndThread();
        yield* Effect.gen(function* () {
          const { desktopWindow, monitors } = yield* openBoth;
          // The launch's first reveal; until then the Dock icon waits for the page.
          emit(main, "ready-to-show");
          yield* settle;
          main.isFullScreen.mockReturnValue(true);
          emit(main, "close");

          // Still visible, so the reveal shows nothing and no `show` event follows.
          if (path === "the Dock icon") yield* desktopWindow.activate;
          else {
            yield* revealWindow.handler(undefined, {
              sender: { id: main.window.webContents.id },
            } as Electron.IpcMainInvokeEvent);
          }
          emit(main, "leave-full-screen");
          emitClosed(monitors);

          assert.equal(main.hide.mock.calls.length, 0);
          assert.equal(main.destroy.mock.calls.length, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("closes a hidden main window with the pop-out after a focus that did not show it", () =>
    Effect.gen(function* () {
      const { main, layer, emit, openBoth } = yield* withMonitorsAndThread();
      yield* Effect.gen(function* () {
        const { monitors } = yield* openBoth;
        emit(main, "close");
        main.window.focus();
        emitClosed(monitors);
        assert.equal(main.destroy.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("shows a hidden main window for an SSH password prompt, and keeps it", () =>
    Effect.gen(function* () {
      const { main, layer, emit, openBoth } = yield* withMonitorsAndThread();
      yield* Effect.gen(function* () {
        const { monitors } = yield* openBoth;
        const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
        emit(main, "close");
        assert.isFalse(main.window.isVisible());

        yield* prompts
          .request({ destination: "devbox", username: null, prompt: "Password", attempt: 1 })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isTrue(main.window.isVisible());

        emitClosed(monitors);
        assert.equal(main.destroy.mock.calls.length, 0);
      }).pipe(
        Effect.provide(
          DesktopSshPasswordPrompts.layer().pipe(
            Layer.provideMerge(layer),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
    }),
  );

  it.effect.each(["did-navigate", "render-process-gone"])(
    "shows a hidden main window again after %s",
    (event) =>
      Effect.gen(function* () {
        const { main, layer, emit, openBoth } = yield* withMonitorsAndThread();
        yield* Effect.gen(function* () {
          const { monitors } = yield* openBoth;
          emit(main, "close");
          main.webContentsListeners.get(event)!({}, { reason: "clean-exit", exitCode: 0 });
          assert.equal(main.showInactive.mock.calls.length, 1);
          assert.equal(monitors.destroy.mock.calls.length, 1);
          emitClosed(monitors);
          assert.equal(main.destroy.mock.calls.length, 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("does not block a quit, or a main window that is already going", () =>
    Effect.gen(function* () {
      const { main, layer, emit, openBoth, settings } = yield* withMonitorsAndThread();
      yield* Effect.gen(function* () {
        const { monitors } = yield* openBoth;
        emit(main, "close");
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);
        assert.equal(emit(main, "close").mock.calls.length, 0);

        main.isDestroyed.mockReturnValue(true);
        emit(main, "closed");
        assert.equal(monitors.destroy.mock.calls.length, 1);
        emitClosed(monitors);
        assert.equal(main.destroy.mock.calls.length, 0);
        assert.isTrue(settings().monitorsWindowPoppedOut);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["win32", "linux"] as const)(
    "closes the main window as before on %s",
    (platform) =>
      Effect.gen(function* () {
        const { main, layer, emit, openBoth } = yield* withMonitorsAndThread(platform);
        yield* Effect.gen(function* () {
          yield* openBoth;
          assert.equal(emit(main, "close").mock.calls.length, 0);
          assert.equal(main.hide.mock.calls.length, 0);
        }).pipe(Effect.provide(layer));
      }),
  );
});
