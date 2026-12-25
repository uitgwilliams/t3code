import { RouterContextProvider, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { APP_DISPLAY_NAME } from "~/branding";
import { useBroadcastMode } from "~/hooks/useBroadcastMode";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import {
  closeMonitorsPopout,
  openMonitorsPopout,
  restoreMonitorsPopout,
  revealMonitorsPopout,
  useMonitorsPopoutStore,
  type MonitorsPopout,
} from "../../monitorsPopoutStore";
import { rememberMonitorsTab, useMonitorsUiStore } from "../../monitorsUiStore";
import { usePanelAnimationSettings } from "../../panelAnimations";
import { registerCommands } from "../../shortcuts/dispatcher";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { QuitHoldOverlay } from "../QuitHoldOverlay";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { createPopoutRouter, startPopoutWindow } from "../ThreadPopoutHost";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "../ui/empty";
import { PortalContainerContext } from "../ui/portal-container";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { useMonitorsAccess, useMonitorsAccessLost } from "./monitors.logic";
import { MonitorsWorkspace } from "./MonitorsWorkspace";

const isMonitorsPath = (pathname: string) => /^\/monitors\/?$/.test(pathname);

/**
 * Opens Monitors in its own window and takes it off the main one. Undefined outside the desktop
 * app, where a covered page is frozen and would freeze the window it draws.
 */
export function usePopOutMonitors(): ((onOpened?: () => void) => void) | undefined {
  const gt = useGT();
  if (window.desktopBridge === undefined) return undefined;
  return (onOpened) => {
    const reportFailure = (error?: unknown) => {
      toastManager.add({
        type: "error",
        title: gt`Could not open the Monitors window`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    };
    void openMonitorsPopout(() => {
      useMonitorsUiStore.setState({ mode: "off" });
      onOpened?.();
    }).then((opened) => {
      if (!opened) reportFailure();
    }, reportFailure);
  };
}

/** Returns from the `/monitors` page to where it was opened from. */
export function useLeaveMonitorsPage(): () => void {
  const router = useRouter();
  const backToMain = useNavigateToMainApp();
  return () => {
    const { pathname, state } = router.state.location;
    if (!isMonitorsPath(pathname)) return;
    if (state.monitorsReturn && router.history.canGoBack()) router.history.back();
    else void backToMain();
  };
}

/** What `/monitors` shows while Monitors is in its own window. */
export function PoppedOutMonitorsState({ onBringBack }: { readonly onBringBack: () => void }) {
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyTitle>
          <T>Monitors is in its own window</T>
        </EmptyTitle>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center">
        <Button size="sm" onClick={onBringBack}>
          <T>Bring back here</T>
        </Button>
        <Button size="sm" variant="outline" onClick={() => revealMonitorsPopout()}>
          <T>Show window</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function MonitorsPopoutWindow({ popout }: { readonly popout: MonitorsPopout }) {
  const gt = useGT();
  const router = useRouter();
  const [popoutRouter] = useState(() => createPopoutRouter(router));
  const environmentId = usePrimaryEnvironmentId();
  const { connected } = useMonitorsAccess();
  const lost = useMonitorsAccessLost();
  const leaveMonitorsPage = useLeaveMonitorsPage();
  const tab = useMonitorsUiStore((state) => state.tab);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the native window once the server takes Monitors away for good
  useEffect(() => {
    if (lost) closeMonitorsPopout();
  }, [lost]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the pop-out window's key scopes and area focus, and stops them when it closes
  useEffect(() => {
    const stop = startPopoutWindow(popout.window);
    // Monitors is already in front here; the key must not reach the browser.
    const unregister = registerCommands(
      { "monitors.toggle": (event) => event.preventDefault() },
      { view: popout.window },
    );
    return () => {
      unregister();
      stop();
    };
  }, [popout.window]);
  const panelAnimations = usePanelAnimationSettings();
  const broadcasting = useBroadcastMode(popout.window);

  const revealing = useRef(false);
  // The main window comes forward before this one closes: on macOS, closing this one while
  // the main window is hidden destroys it.
  const afterReveal = (move: () => void) => {
    if (!window.desktopBridge) return move();
    if (revealing.current) return;
    revealing.current = true;
    void window.desktopBridge
      .revealWindow()
      .catch(() => {})
      .then(() => {
        revealing.current = false;
        // Closed while waiting: there is nothing left to move.
        if (useMonitorsPopoutStore.getState().popout === popout) move();
      });
  };
  const dock = () =>
    afterReveal(() => {
      useMonitorsUiStore.setState({ mode: "docked" });
      closeMonitorsPopout();
      leaveMonitorsPage();
    });
  const expand = () =>
    afterReveal(() => {
      closeMonitorsPopout();
      const onPage = isMonitorsPath(router.state.location.pathname);
      void router.navigate({
        to: "/monitors",
        search: { tab },
        state: onPage ? (previous) => previous : { monitorsReturn: true },
        replace: onPage,
      });
    });

  return createPortal(
    <div
      className="flex h-dvh min-h-0 flex-col bg-background text-foreground"
      data-panel-animations={panelAnimations.active ? "true" : "false"}
      style={{ "--panel-animation-duration": `${panelAnimations.durationMs}ms` } as CSSProperties}
    >
      {/* React moves a title to the head of the document it is drawn in: the native window's name. */}
      <title>{broadcasting ? APP_DISPLAY_NAME : gt`Monitors`}</title>
      <RouterContextProvider router={popoutRouter}>
        <OwnerWindowContext value={popout.window}>
          <PortalContainerContext value={popout.popups}>
            <SharedTooltipProvider>
              <MonitorsWorkspace
                environmentId={environmentId}
                connected={connected}
                expanded={false}
                tab={tab}
                onTab={rememberMonitorsTab}
                onDock={dock}
                onSwitch={expand}
                onClose={closeMonitorsPopout}
              />
            </SharedTooltipProvider>
          </PortalContainerContext>
        </OwnerWindowContext>
      </RouterContextProvider>
      <QuitHoldOverlay />
    </div>,
    popout.content,
  );
}

/** Draws Monitors into its own window while it has one. */
export function MonitorsPopoutHost() {
  const popout = useMonitorsPopoutStore((state) => state.popout);
  const available = useMonitorsAccess().environmentId !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- brings the native window back once the server offers Monitors
  useEffect(() => {
    if (available) restoreMonitorsPopout(() => useMonitorsUiStore.setState({ mode: "off" }));
  }, [available]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the native window when a route without the app shell, such as /connect, unmounts this host
  useEffect(() => closeMonitorsPopout, []);
  return popout && <MonitorsPopoutWindow popout={popout} />;
}
