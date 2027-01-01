import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { openDevFrontend, type ProxySource } from "../electron/FrontendServer.ts";
import { DesktopHaloWatch } from "../halo/DesktopHaloWatch.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

type Selection = DesktopAppSettings.CustomFrontend;
type FrontendInput = { readonly server: string } | { readonly directory: string };
export type CustomFrontendSource = Required<ProxySource> | { readonly assetDirectory: string };

export class DesktopCustomFrontend extends Context.Service<
  DesktopCustomFrontend,
  {
    readonly current: () => CustomFrontendSource | undefined;
    readonly start: Effect.Effect<void>;
    readonly choose: (
      input: FrontendInput,
      approve: (candidate: Selection) => Effect.Effect<boolean>,
    ) => Effect.Effect<string | undefined>;
    readonly restore: Effect.Effect<void>;
    readonly onChange: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/app/DesktopCustomFrontend") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const window = yield* DesktopWindow.DesktopWindow;
  const halo = Option.getOrUndefined(yield* Effect.serviceOption(DesktopHaloWatch));
  const reload = window.runMainContentsCommand("forceReload");
  const watcher = yield* FiberHandle.make<void>();
  const switches = yield* Semaphore.make(1);
  const listeners = new Set<() => void>();
  let current: CustomFrontendSource | undefined;
  const revoke = halo?.revoke ?? Effect.void;

  const switchFrontend = (selectBundled: boolean, change: Effect.Effect<void>) =>
    Effect.suspend(() => {
      if (halo?.configuredSession() && (selectBundled || halo.selectedSession())) {
        return window.replaceMainFrontend(revoke, change);
      }
      return revoke.pipe(Effect.andThen(change), Effect.andThen(reload));
    });

  const notify = Effect.sync(() => {
    for (const listener of listeners) listener();
  });
  const onChange = (listener: () => void) =>
    Effect.acquireRelease(
      Effect.sync(() => listeners.add(listener)),
      () => Effect.sync(() => listeners.delete(listener)),
    ).pipe(Effect.asVoid);

  const openDirectory = Effect.fn("desktop.customFrontend.openDirectory")(
    function* (directory: string) {
      if (!path.isAbsolute(directory)) return;
      const assetDirectory = yield* fileSystem.realPath(directory);
      const index = path.join(assetDirectory, "index.html");
      // Every build rewrites index.html; reads never touch it. Windows reports NTFS
      // last-access updates as changes, so other files' events alone mean nothing.
      const indexVersion = Effect.gen(function* () {
        const resolved = yield* fileSystem.realPath(index);
        if (!resolved.startsWith(assetDirectory + path.sep)) return undefined;
        const info = yield* fileSystem.stat(resolved);
        if (info.type !== "File") return undefined;
        return `${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`;
      }).pipe(Effect.orElseSucceed(() => undefined));
      let loadedVersion = yield* indexVersion;
      if (loadedVersion === undefined) return;

      // Some builds replace dist itself. Its old watcher follows the old inode.
      const replacements = fileSystem
        .watch(path.dirname(assetDirectory))
        .pipe(Stream.filter((event) => event.path === path.basename(assetDirectory)));
      const changes = fileSystem
        .watch(assetDirectory, { recursive: true })
        .pipe(Stream.catch(() => Stream.empty));
      return {
        source: { assetDirectory },
        selection: { directory: assetDirectory },
        cancel: Effect.void,
        watch: Stream.make(null).pipe(
          Stream.concat(replacements),
          Stream.switchMap((event) =>
            event === null ? changes : Stream.make(event).pipe(Stream.concat(changes)),
          ),
          Stream.debounce("300 millis"),
          Stream.filterEffect(() =>
            indexVersion.pipe(
              Effect.map((version) => {
                if (version === undefined || version === loadedVersion) return false;
                loadedVersion = version;
                return true;
              }),
            ),
          ),
          Stream.runForEach(() => reload),
          Effect.ignore,
          Effect.andThen(Effect.never),
        ),
      };
    },
    Effect.orElseSucceed(() => undefined),
  );

  type Opened = NonNullable<Effect.Success<ReturnType<typeof open>>>;
  // Untraced: both branches are traced operations of their own.
  const open = Effect.fnUntraced(function* (input: FrontendInput | Selection) {
    return "server" in input
      ? yield* openDevFrontend(input)
      : yield* openDirectory(input.directory);
  });

  // A restarted Vite gets a new instance id. Until the same checkout answers again,
  // requests fail against the old one and the window shows the unavailable page.
  // Untraced: it lives as long as the frontend; each reconnect gets its own span.
  const follow = Effect.fnUntraced(function* (opened: Opened) {
    let next = opened;
    for (;;) {
      yield* next.watch;
      let reopened: Opened | undefined;
      while (!(reopened = yield* open(next.selection))) yield* Effect.sleep("1 second");
      next = reopened;
      yield* switchFrontend(
        false,
        Effect.sync(() => {
          current = next.source;
        }).pipe(Effect.andThen(notify)),
      ).pipe(
        switches.withPermits(1),
        Effect.onInterrupt(() => reopened.cancel),
        Effect.withSpan("desktop.customFrontend.reconnect"),
      );
    }
  });

  const activate = Effect.fn("desktop.customFrontend.activate")(function* (opened: Opened) {
    current = opened.source;
    yield* FiberHandle.run(watcher, follow(opened));
  });

  const start = Effect.gen(function* () {
    const saved = (yield* settings.get).customFrontend;
    if (!saved) {
      if (halo?.configuredSession()) {
        yield* switchFrontend(true, Effect.sync(halo.allowBundled));
      }
      return;
    }
    const next = yield* open(saved);
    if (!next) return;
    // A saved directory must still resolve to the path approved by the user.
    if (
      "directory" in saved &&
      "assetDirectory" in next.source &&
      saved.directory !== next.source.assetDirectory
    )
      return;
    // The window may already have loaded the bundle while the saved server answered.
    yield* switchFrontend(false, activate(next));
  }).pipe(switches.withPermits(1));

  const choose = Effect.fn("desktop.customFrontend.choose")(
    function* (input: FrontendInput, approve: (candidate: Selection) => Effect.Effect<boolean>) {
      const next = yield* Effect.acquireRelease(
        open(input),
        (candidate) => (candidate && candidate.source !== current ? candidate.cancel : Effect.void),
        { interruptible: true },
      );
      if (!next) {
        return "server" in input
          ? m(
              msg(
                "Enter the root URL of a running T3 Code development server on this device, your LAN or your tailnet.",
              ),
            )
          : m(msg("Enter the full path to a build folder containing index.html."));
      }
      if (!(yield* approve(next.selection))) return;
      return yield* Effect.gen(function* () {
        const save = settings.setCustomFrontend(next.selection).pipe(Effect.isSuccess);
        const change = activate(next).pipe(Effect.andThen(notify));
        let saved = false;
        if (halo?.selectedSession()) {
          yield* switchFrontend(
            false,
            Effect.gen(function* () {
              saved = yield* save;
              if (saved) yield* change;
              else halo.allowBundled();
            }),
          );
        } else {
          saved = yield* save;
          if (saved) yield* switchFrontend(false, change);
        }
        if (!saved) return m(msg("Could not save the frontend preference"));
      }).pipe(Effect.uninterruptible);
    },
    Effect.scoped,
    switches.withPermits(1),
  );

  const restore = Effect.gen(function* () {
    const selection = (yield* settings.get).customFrontend;
    if (!current && selection === null) return;
    let saved = false;
    // Recovery must work even when the settings file has become unwritable.
    yield* switchFrontend(
      true,
      Effect.gen(function* () {
        current = undefined;
        yield* FiberHandle.clear(watcher);
        saved = yield* settings.setCustomFrontend(null).pipe(Effect.isSuccess);
        if (saved) halo?.allowBundled();
        yield* notify;
      }),
    );
    if (!saved) {
      yield* dialog
        .showMessageBox({
          type: "warning",
          message: m(msg("Could not save the frontend preference")),
          buttons: [m(msg("OK"))],
        })
        .pipe(Effect.ignore);
    }
  }).pipe(switches.withPermits(1), Effect.withSpan("desktop.customFrontend.restore"));

  return DesktopCustomFrontend.of({ current: () => current, start, choose, restore, onChange });
});

export const layer = Layer.effect(DesktopCustomFrontend, make);
