import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { isElectron } from "./env";
import { createPopoutContainer, openPopoutWindow } from "./lib/popoutWindow";

export interface ThreadPopout {
  readonly key: string;
  /** The window's name, which is how the desktop app finds it. */
  readonly name: string;
  readonly threadRef: ScopedThreadRef;
  readonly window: Window;
  /** Where React draws the chat. */
  readonly chat: HTMLElement;
  /** Where the chat's menus, popovers, tooltips and dialogs mount. */
  readonly popups: HTMLElement;
  /** The chat, which `openThreadPopout` loads before it lists the window. */
  readonly ChatView: typeof import("./components/ChatView").default;
  readonly stopMirroringStyles: () => void;
}

/**
 * Threads shown in their own window. The window is an empty document this page draws into, so a
 * pop-out shares this page's connections, drafts and thread state instead of starting a client.
 *
 * Desktop only: a browser freezes the frames, timers and resize observers of a covered or
 * background page, which would freeze the pop-outs it draws. The desktop app keeps its page running.
 */
export const useThreadPopoutStore = create<{
  readonly popouts: ReadonlyArray<ThreadPopout>;
  /**
   * The quote each pop-out last went to, by thread key. The main window keeps a quote in its URL;
   * a pop-out must leave that URL alone.
   */
  readonly citations: Readonly<Record<string, ThreadPopoutCitation>>;
  /** The pop-out the user last worked in, by thread key; null when that is the main window. */
  readonly workingKey: string | null;
}>(() => ({ popouts: [], citations: {}, workingKey: null }));

export interface ThreadPopoutCitation {
  readonly citation: AssistantCitation;
  /** Changes on every click, so the same quote can be revealed again. */
  readonly activation: string;
}

export const threadPopoutsSupported = isElectron;

// `window.open` reuses a window that has the same name, and a closing window keeps its name for a
// moment. A fresh name for each pop-out always makes a new window.
let openedPopouts = 0;

function findThreadPopout(threadRef: ScopedThreadRef): ThreadPopout | undefined {
  const key = scopedThreadKey(threadRef);
  return useThreadPopoutStore.getState().popouts.find((popout) => popout.key === key);
}

export function useThreadPopout(threadRef: ScopedThreadRef | null): ThreadPopout | undefined {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  return useThreadPopoutStore((state) => state.popouts.find((popout) => popout.key === key));
}

/**
 * The pop-out the user is working in, if it is not the main window. The app's dialogs and toasts
 * are hosted once, in the main window's tree; they draw in this window so the user sees them.
 */
export function useWorkingThreadPopout(): ThreadPopout | undefined {
  return useThreadPopoutStore((state) =>
    state.popouts.find((popout) => popout.key === state.workingKey),
  );
}

let watchingMainWindowFocus = false;
function watchMainWindowFocus(): void {
  if (watchingMainWindowFocus) return;
  watchingMainWindowFocus = true;
  window.addEventListener("focus", () => useThreadPopoutStore.setState({ workingKey: null }));
}

export function isThreadPoppedOut(threadRef: ScopedThreadRef): boolean {
  return findThreadPopout(threadRef) !== undefined;
}

/** The window that shows the thread by itself, if it has one. */
export function threadPopoutWindow(threadRef: ScopedThreadRef): Window | undefined {
  return findThreadPopout(threadRef)?.window;
}

/** Whether the user is looking at the thread in its own window. */
export function isThreadPopoutFocused(threadRef: ScopedThreadRef): boolean {
  return findThreadPopout(threadRef)?.window.document.hasFocus() ?? false;
}

/** Shows a quote of the thread in its own window. */
export function showThreadPopoutCitation(
  threadRef: ScopedThreadRef,
  citation: ThreadPopoutCitation,
): void {
  useThreadPopoutStore.setState((state) => ({
    citations: { ...state.citations, [scopedThreadKey(threadRef)]: citation },
  }));
}

/** The pop-out that has the keyboard, if one does. */
export function focusedThreadPopout(): ThreadPopout | undefined {
  return useThreadPopoutStore
    .getState()
    .popouts.find((popout) => popout.window.document.hasFocus());
}

/**
 * The clipboard of the window the user is working in. A document can write to the clipboard only
 * while it has focus, and a click in a pop-out leaves this page's document without it.
 */
export function focusedClipboard(): Clipboard {
  return (focusedThreadPopout()?.window.navigator ?? navigator).clipboard;
}

/**
 * Raises the thread's window, and says whether it has one. A page cannot raise an Electron window
 * by itself.
 */
export function revealThreadPopout(threadRef: ScopedThreadRef): boolean {
  const popout = findThreadPopout(threadRef);
  if (popout) void window.desktopBridge?.revealThreadPopout(popout.name);
  return popout !== undefined;
}

const opening = new Set<string>();
// One controller for each open that is still waiting. `closeAllThreadPopouts` aborts them.
const pendingOpens = new Set<AbortController>();

/**
 * Opens the thread in its own window, or raises the one it already has. False when the window
 * could not be made; a request that another one overtakes is not a failure. `popOutThread`
 * reports a failure to the user.
 */
export async function openThreadPopout(
  threadRef: ScopedThreadRef,
  // The caller imports the chat. The EPUB preview page bundles this store too, and an import()
  // here makes Rolldown move the main page's modules into extra eagerly loaded chunks.
  loadChat: () => Promise<typeof import("./components/threadPopoutChat")>,
): Promise<boolean> {
  if (revealThreadPopout(threadRef)) return true;
  const key = scopedThreadKey(threadRef);
  // A second request for the same thread can arrive while the first one waits.
  if (opening.has(key)) return true;
  opening.add(key);
  const pending = new AbortController();
  pendingOpens.add(pending);
  try {
    openedPopouts += 1;
    const name = `t3-thread-popout:${openedPopouts}`;
    const result = await openPopoutWindow({
      name,
      signal: pending.signal,
      // The chat loads here, with the first pop-out, so pages without one do not download it. It
      // must not load under Suspense instead: React holds a suspended tree back for a moment before
      // it shows it, and the composer's editor is destroyed when its first render is not shown at
      // once.
      load: loadChat,
      commit: ({ window: child, stopMirroringStyles }, chat) => {
        // The chat's file icons point at a sprite, which they find only in their own document.
        chat.ensurePierreIconSprite(child.document);
        const popout: ThreadPopout = {
          key,
          name,
          threadRef,
          window: child,
          chat: createPopoutContainer(child.document),
          popups: createPopoutContainer(child.document),
          ChatView: chat.ChatView,
          stopMirroringStyles,
        };
        // The user closing the window returns the thread to the main window.
        child.addEventListener("pagehide", () => closeThreadPopout(threadRef));
        watchMainWindowFocus();
        child.addEventListener("focus", () => useThreadPopoutStore.setState({ workingKey: key }));
        // A new window opens in front, but the user can leave it while the chat loads.
        useThreadPopoutStore.setState((state) => ({
          popouts: [...state.popouts, popout],
          workingKey: child.document.hasFocus() ? key : state.workingKey,
        }));
      },
    });
    return result !== "blocked";
  } finally {
    opening.delete(key);
    pendingOpens.delete(pending);
  }
}

/** Closes every pop-out. Nothing draws into them once the part of the app that does is gone. */
export function closeAllThreadPopouts(): void {
  for (const pending of pendingOpens) pending.abort();
  for (const popout of useThreadPopoutStore.getState().popouts) closeThreadPopout(popout.threadRef);
}

/** Closes the thread's window, which returns the thread to the main window. */
export function closeThreadPopout(threadRef: ScopedThreadRef): void {
  const popout = findThreadPopout(threadRef);
  if (!popout) return;
  useThreadPopoutStore.setState((state) => {
    const { [popout.key]: _citation, ...citations } = state.citations;
    return {
      popouts: state.popouts.filter((entry) => entry !== popout),
      citations,
      workingKey: state.workingKey === popout.key ? null : state.workingKey,
    };
  });
  popout.stopMirroringStyles();
  popout.window.close();
}
