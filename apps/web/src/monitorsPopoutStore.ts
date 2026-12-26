import { MONITORS_POPOUT_NAME_PREFIX } from "@t3tools/contracts/ipc";
import { create } from "zustand";

import { createPopoutContainer, openPopoutWindow, type PopoutShell } from "./lib/popoutWindow";
import { useThreadPopoutStore } from "./threadPopoutStore";

export interface MonitorsPopout extends PopoutShell {
  /** The window's name, which is how the desktop app finds it. */
  readonly name: string;
  /** Where React draws Monitors. */
  readonly content: HTMLElement;
  /** Where its menus, tooltips and dialogs mount. */
  readonly popups: HTMLElement;
}

/** Monitors in its own window, which this page draws into like a thread pop-out. */
export const useMonitorsPopoutStore = create<{ readonly popout: MonitorsPopout | null }>(() => ({
  popout: null,
}));

export { MONITORS_POPOUT_NAME_PREFIX };

// `window.open` can hand back a closing window that has the same name. A fresh name for each
// open always makes a new window.
let openedPopouts = 0;

let pending: { readonly result: Promise<boolean>; readonly abort: AbortController } | null = null;

/**
 * Opens Monitors in its own window, or raises the one it has. False when no window could be made.
 * `onOpened` runs once the window is listed, once however many requests waited for it.
 */
export function openMonitorsPopout(
  onOpened: () => void,
  allow?: (name: string) => Promise<boolean>,
): Promise<boolean> {
  if (revealMonitorsPopout()) return Promise.resolve(true);
  if (pending) return pending.result;
  const abort = new AbortController();
  openedPopouts += 1;
  const name = `${MONITORS_POPOUT_NAME_PREFIX}${openedPopouts}`;
  const result = openPopoutWindow({
    name,
    ...(allow ? { allow: () => allow(name) } : {}),
    signal: abort.signal,
    load: () => Promise.resolve(),
    commit: (shell) => {
      const popout: MonitorsPopout = {
        ...shell,
        name,
        content: createPopoutContainer(shell.window.document),
        popups: createPopoutContainer(shell.window.document),
      };
      // The window also goes away on quit and reload, which the page cannot tell from the user
      // closing it. The desktop app can, so nothing is forgotten here.
      shell.window.addEventListener("pagehide", () => {
        if (useMonitorsPopoutStore.getState().popout === popout) discardMonitorsPopout();
      });
      // The app's dialogs and toasts draw in the main window, not in a thread pop-out behind this.
      shell.window.addEventListener("focus", () =>
        useThreadPopoutStore.setState({ workingKey: null }),
      );
      useMonitorsPopoutStore.setState({ popout });
      if (shell.window.document.hasFocus()) useThreadPopoutStore.setState({ workingKey: null });
      onOpened();
    },
  }).then((outcome) => outcome !== "blocked");
  const current = { result, abort };
  pending = current;
  const settle = () => {
    if (pending === current) pending = null;
  };
  void result.then(settle, settle);
  return result;
}

/**
 * Brings back a window that was open at the last quit or reload. Stays quiet, and stops
 * remembering it, when no window can be made.
 */
export function restoreMonitorsPopout(onOpened: () => void): void {
  const allow = window.desktopBridge?.allowMonitorsPopoutRestore;
  if (!allow || pending || useMonitorsPopoutStore.getState().popout) return;
  const forget = () => void window.desktopBridge?.forgetMonitorsPopout();
  void openMonitorsPopout(onOpened, allow).then((opened) => {
    if (!opened) forget();
  }, forget);
}

/** Takes Monitors out of its window, or stops the one that is still getting ready. */
export function closeMonitorsPopout(): void {
  if (useMonitorsPopoutStore.getState().popout) void window.desktopBridge?.forgetMonitorsPopout?.();
  discardMonitorsPopout();
}

function discardMonitorsPopout(): void {
  pending?.abort.abort();
  pending = null;
  const { popout } = useMonitorsPopoutStore.getState();
  if (!popout) return;
  // Off the list first, so the window's `pagehide` does not read this as the user closing it.
  useMonitorsPopoutStore.setState({ popout: null });
  popout.stopMirroringStyles();
  popout.window.close();
}

/** Raises the Monitors window, and says whether there is one. */
export function revealMonitorsPopout(): boolean {
  const { popout } = useMonitorsPopoutStore.getState();
  if (popout) void window.desktopBridge?.revealThreadPopout(popout.name);
  return popout !== null;
}
