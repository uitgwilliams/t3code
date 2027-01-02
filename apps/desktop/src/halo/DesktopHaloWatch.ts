// oxlint-disable-next-line effecttsgo/node-builtin-import -- The isolated preload keeps a native, per-document grant.
import * as NodeCrypto from "node:crypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { HaloWatchNativeOperation, type HaloWatchNativeResult } from "@t3tools/contracts/ipc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { getDesktopOrigin } from "../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { HALO_WATCH_GRANT_CHANNEL, HALO_WATCH_INVOKE_CHANNEL } from "../ipc/channels.ts";
import {
  canConfigureHaloWatch,
  openNativeHaloWatch,
  verifyHaloWatchInstallation,
} from "./HaloWatchNative.ts";
import { makeHaloWatchDocuments } from "./HaloWatchDocuments.ts";

const unavailable = { status: "unavailable" } as const;
const signedOut = { status: "signedOut" } as const;
const decodeOperation = Schema.decodeUnknownOption(HaloWatchNativeOperation);
const desktopOrigin = getDesktopOrigin(false);

function bundledUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.protocol + "//" + url.host !== desktopOrigin) return;
    url.hash = "";
    return url.href;
  } catch {
    return;
  }
}

export class DesktopHaloWatch extends Context.Service<
  DesktopHaloWatch,
  {
    readonly configure: (enabled: boolean) => Effect.Effect<void>;
    readonly configuredSession: () => Electron.Session | undefined;
    readonly selectedSession: () => Electron.Session | undefined;
    readonly allowBundled: () => void;
    readonly revoke: Effect.Effect<void>;
    readonly disable: Effect.Effect<void>;
    readonly attach: (window: Electron.BrowserWindow) => void;
    readonly documentResponse: (url: string) => (() => void) | undefined;
  }
>()("@t3tools/desktop/halo/DesktopHaloWatch") {}

export const make = Effect.fn("desktop.haloWatch.make")(function* (input: {
  readonly environment: Pick<
    DesktopEnvironment.DesktopEnvironment["Service"],
    "platform" | "isDevelopment" | "isPackaged" | "resourcesPath" | "appRoot" | "clientAssetsDir"
  >;
  readonly execPath: string;
  readonly main: ElectronWindow.ElectronWindow["Service"]["main"];
  readonly ipc: DesktopIpc.DesktopIpc["Service"];
  readonly loadSession: (partition: string) => Electron.Session;
  readonly verify: typeof verifyHaloWatchInstallation;
  readonly open: typeof openNativeHaloWatch;
}) {
  const { environment, execPath, ipc } = input;
  const context = yield* Effect.context<never>();
  const runSync = Effect.runSyncWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const runMain = () => Option.getOrUndefined(runSync(input.main));
  let executable: string | undefined;
  let session: Electron.Session | undefined;
  let bundledSelection = false;
  let child: ReturnType<typeof openNativeHaloWatch> | undefined;
  let stopping: Promise<void> | undefined;
  type Navigation = {
    readonly generation: number;
    readonly url: string;
    served: boolean;
    frame?: Electron.WebFrameMain;
  };
  let main: Electron.BrowserWindow | undefined;
  let navigation: Navigation | undefined;

  const stop = () => {
    const previous = child;
    if (!previous) return stopping ?? Promise.resolve();
    child = undefined;
    stopping = previous.stop().finally(() => {
      stopping = undefined;
    });
    return stopping;
  };

  const configure = (enabled: boolean) =>
    Effect.promise(async () => {
      if (!canConfigureHaloWatch(environment, enabled)) return;
      const trusted = await input.verify(environment, execPath);
      if (!trusted) return;
      try {
        const probe = input.open(trusted);
        const verified = await probe.ready;
        await probe.stop();
        if (!verified) return;
        session = input.loadSession("persist:g3-halo-bundled");
        executable = trusted;
      } catch {
        // A missing, incompatible or untrusted helper leaves the regular desktop available.
      }
    });

  const documents = makeHaloWatchDocuments({
    isCurrent: (document) =>
      main !== undefined &&
      main === runMain() &&
      !main.isDestroyed() &&
      main.webContents.session === session &&
      main.webContents.id === document.senderId &&
      main.webContents.mainFrame === document.frame &&
      !!bundledUrl(main.webContents.getURL()),
    stop,
    publish: (document, grant) =>
      (document.frame as Electron.WebFrameMain).send(HALO_WATCH_GRANT_CHANNEL, grant),
    register: async (authorized) => {
      const scope = await runPromise(Scope.make());
      const close = () => runPromise(Scope.close(scope, Exit.void));
      try {
        await runPromise(
          ipc
            .handle({
              channel: HALO_WATCH_INVOKE_CHANNEL,
              handler: (raw, event) =>
                Effect.promise(async (): Promise<HaloWatchNativeResult> => {
                  if (
                    !event ||
                    typeof raw !== "object" ||
                    raw === null ||
                    !("grant" in raw) ||
                    !("operation" in raw)
                  )
                    return unavailable;
                  const grant = raw.grant;
                  const allows = () => authorized(event.sender.id, event.senderFrame, grant);
                  if (!allows()) return unavailable;
                  const request = decodeOperation(raw.operation);
                  if (Option.isNone(request)) return unavailable;
                  const operation = request.value;
                  if (operation.operation === "signOut") {
                    await stop();
                    return allows() ? signedOut : unavailable;
                  }
                  if (operation.operation === "signIn") {
                    if (!executable || !main?.isFocused()) return unavailable;
                    if (stopping) await stopping;
                    if (child?.isClosed()) await stop();
                    if (!allows()) return unavailable;
                    if (!child || child.isClosed()) {
                      try {
                        child = input.open(executable);
                      } catch {
                        return unavailable;
                      }
                    }
                  }
                  const sessionChild = child;
                  if (!sessionChild || sessionChild.isClosed()) return signedOut;
                  const value = await sessionChild.request(operation);
                  return allows() && sessionChild === child ? value : unavailable;
                }),
            })
            .pipe(Effect.provideService(Scope.Scope, scope)),
        );
      } catch (error) {
        await close();
        throw error;
      }
      return close;
    },
  });

  const revoke = Effect.promise(() => {
    navigation = undefined;
    bundledSelection = false;
    return documents.revoke();
  });
  const disable = Effect.promise(() => {
    navigation = undefined;
    executable = undefined;
    return documents.revoke();
  });
  yield* Effect.addFinalizer(() => revoke);

  const attach = (window: Electron.BrowserWindow) => {
    const contents = window.webContents;
    if (!session || contents.session !== session || !documents.isBundled()) return;
    main = window;
    const invalidate = () => {
      if (main !== window) return;
      navigation = undefined;
      void documents.invalidate().catch(() => {});
    };
    contents.on("did-start-navigation", (details) => {
      if (main !== window || !details.isMainFrame || details.isSameDocument) return;
      invalidate();
      const url = bundledUrl(details.url);
      if (url) navigation = { url, generation: documents.generation(), served: false };
    });
    contents.on(
      "did-frame-navigate",
      (_event, url, _code, _text, mainFrame, processId, routingId) => {
        if (main !== window || !mainFrame || !navigation || bundledUrl(url) !== navigation.url)
          return;
        const frame = contents.mainFrame;
        if (frame.processId === processId && frame.routingId === routingId)
          navigation.frame = frame;
      },
    );
    contents.on("did-finish-load", () => {
      if (main !== window || !navigation?.served || navigation.frame !== contents.mainFrame) return;
      void documents
        .commit(
          {
            senderId: contents.id,
            frame: navigation.frame,
            grant: NodeCrypto.randomUUID(),
          },
          navigation.generation,
        )
        .catch(() => {});
    });
    contents.on("render-process-gone", invalidate);
    contents.once("destroyed", () => {
      invalidate();
      if (main === window) main = undefined;
    });
  };

  return DesktopHaloWatch.of({
    configure,
    configuredSession: () => session,
    selectedSession: () => (bundledSelection ? session : undefined),
    allowBundled: () => {
      bundledSelection = true;
      if (executable) documents.allowBundled();
    },
    revoke,
    disable,
    attach,
    documentResponse: (url) => {
      const request = navigation;
      if (!request || bundledUrl(url) !== request.url) return undefined;
      return () => {
        if (navigation === request) request.served = true;
      };
    },
  });
});

export const layer = Layer.effect(
  DesktopHaloWatch,
  Effect.gen(function* () {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    return yield* make({
      environment: yield* DesktopEnvironment.DesktopEnvironment,
      execPath: yield* HostProcess.ExecutablePath,
      main: electronWindow.main,
      ipc: yield* DesktopIpc.DesktopIpc,
      loadSession: (partition) => Electron.session.fromPartition(partition),
      verify: verifyHaloWatchInstallation,
      open: openNativeHaloWatch,
    });
  }),
);
