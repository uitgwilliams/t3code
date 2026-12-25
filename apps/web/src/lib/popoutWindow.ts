import { isMacPlatform } from "@t3tools/shared/keybindings";

import { readAppliedThemeCss, subscribeThemeCss } from "../themeCss";
import { trackPenPresses } from "./pressPointer";

/**
 * The native window behind a pop-out: an empty document this page draws into. Thread pop-outs and
 * the Monitors pop-out both open theirs here.
 */
export interface PopoutShell {
  readonly window: Window;
  readonly stopMirroringStyles: () => void;
}

interface WindowControlsOverlay extends EventTarget {
  readonly visible: boolean;
}

function windowControlsOverlayOf(view: Window | null): WindowControlsOverlay | undefined {
  const navigator: (Navigator & { windowControlsOverlay?: WindowControlsOverlay }) | undefined =
    view?.navigator;
  return navigator?.windowControlsOverlay;
}

/**
 * Copies this page's styles and root attributes into `child`, and keeps them current. The `wco`
 * class is the child's own: each window reports whether its native buttons cover its page.
 */
function mirrorDocumentStyles(child: Document): () => void {
  const copies = new Map<Node, Node>();
  const overlay = windowControlsOverlayOf(child.defaultView);
  const syncHead = () => {
    const sources = document.head.querySelectorAll('style, link[rel="stylesheet"]');
    const live = new Set<Node>(sources);
    for (const [source, copy] of copies) {
      if (live.has(source)) continue;
      copy.parentNode?.removeChild(copy);
      copies.delete(source);
    }
    for (const source of sources) {
      const previous = copies.get(source);
      if (previous?.textContent === source.textContent) continue;
      const copy = child.importNode(source, true);
      if (previous) previous.parentNode?.replaceChild(copy, previous);
      else child.head.appendChild(copy);
      copies.set(source, copy);
    }
  };
  const syncRoot = () => {
    const source = document.documentElement;
    for (const name of child.documentElement.getAttributeNames()) {
      if (!source.hasAttribute(name)) child.documentElement.removeAttribute(name);
    }
    for (const name of source.getAttributeNames()) {
      child.documentElement.setAttribute(name, source.getAttribute(name) ?? "");
    }
    child.documentElement.classList.toggle("wco", overlay?.visible === true);
  };
  syncHead();
  syncRoot();
  // A theme's own CSS is a constructed sheet, which only the document that made it can use.
  const view = child.defaultView;
  const themeCopy = view ? new view.CSSStyleSheet() : null;
  const syncThemeCss = () => themeCopy?.replaceSync(readAppliedThemeCss());
  if (themeCopy) child.adoptedStyleSheets = [themeCopy];
  syncThemeCss();
  const stopThemeCss = subscribeThemeCss(syncThemeCss);
  const headObserver = new MutationObserver(syncHead);
  headObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
  const rootObserver = new MutationObserver(syncRoot);
  rootObserver.observe(document.documentElement, { attributes: true });
  overlay?.addEventListener("geometrychange", syncRoot);
  return () => {
    headObserver.disconnect();
    rootObserver.disconnect();
    overlay?.removeEventListener("geometrychange", syncRoot);
    stopThemeCss();
  };
}

/**
 * Marks the pop-out's body while macOS draws its window buttons over the page, which it does
 * except in full screen. A new pop-out starts windowed unless it opens from a full screen window;
 * then the desktop app sends its state once at creation. The root's attributes are this page's,
 * which `mirrorDocumentStyles` copies over.
 */
function trackWindowButtons(child: Document, name: string): () => void {
  if (!isMacPlatform(navigator.platform)) return () => {};
  child.body.toggleAttribute("data-popout-window-buttons", true);
  const onChange = window.desktopBridge?.onWindowFullscreenStateChange;
  if (typeof onChange !== "function") return () => {};
  return onChange((fullscreen) => {
    child.body.toggleAttribute("data-popout-window-buttons", !fullscreen);
    child.body.toggleAttribute("data-window-fullscreen", fullscreen);
  }, name);
}

/**
 * A node made by another window's document is not an instance of this page's `Element`, which
 * breaks `instanceof` checks across the app and its libraries. React, and libraries that portal
 * into a node of their own, make nodes with the document they draw in. The pop-out's document
 * makes them with this page's document instead, and adopts them when they are inserted.
 */
function makeNodesWithThisDocument(child: Document): void {
  Object.defineProperties(child, {
    createElement: { value: document.createElement.bind(document) },
    createElementNS: { value: document.createElementNS.bind(document) },
    createTextNode: { value: document.createTextNode.bind(document) },
    createComment: { value: document.createComment.bind(document) },
    createDocumentFragment: { value: document.createDocumentFragment.bind(document) },
  });
}

/**
 * Closes a pop-out. It goes on a later task, and until then `window.open` with its name would
 * hand back this window, so it gives up the name first.
 */
export function closePopoutWindow(child: Window): void {
  child.name = "";
  child.close();
}

export function createPopoutContainer(child: Document): HTMLElement {
  const container = document.createElement("div");
  child.body.appendChild(container);
  return container;
}

/**
 * The packaged app loads its styles from files. A chat drawn before they arrive is measured
 * unstyled, and the timeline keeps the widest width it has measured.
 */
function stylesLoaded(child: Document): Promise<unknown> {
  const pending = [
    ...child.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
  ].filter((link) => link.sheet === null);
  return Promise.all(
    pending.map(
      (link) =>
        new Promise((resolve) => {
          link.addEventListener("load", resolve, { once: true });
          link.addEventListener("error", resolve, { once: true });
        }),
    ),
  );
}

/**
 * Opens a pop-out window under `name`, readies its document and waits for `load`. `commit` lists
 * the window; one that does not get there is closed. "blocked" means no window could be made, and
 * "abandoned" that it was closed, or `signal` aborted, while it got ready.
 */
export async function openPopoutWindow<Loaded>(options: {
  /** How the desktop app knows the window, which it allows to open once. */
  readonly name: string;
  readonly signal: AbortSignal;
  readonly load: () => Promise<Loaded>;
  readonly commit: (shell: PopoutShell, loaded: Loaded) => void;
}): Promise<"opened" | "abandoned" | "blocked"> {
  const { name, signal } = options;
  await window.desktopBridge?.allowThreadPopout(name);
  if (signal.aborted) return "abandoned";
  const child = window.open("about:blank", name, "popup");
  if (child === null) return "blocked";
  makeNodesWithThisDocument(child.document);
  trackPenPresses(child.document);
  const stopMirroringDocument = mirrorDocumentStyles(child.document);
  const stopTrackingWindowButtons = trackWindowButtons(child.document, name);
  const stopMirroringStyles = () => {
    stopMirroringDocument();
    stopTrackingWindowButtons();
  };
  const close = () => closePopoutWindow(child);
  signal.addEventListener("abort", close);
  let committed = false;
  try {
    // A window closed while it gets ready never reports its styles as loaded.
    const closed = new Promise<"closed">((resolve) => {
      child.addEventListener("pagehide", () => resolve("closed"), { once: true });
    });
    const ready = await Promise.race([
      Promise.all([options.load(), stylesLoaded(child.document)]),
      closed,
    ]);
    if (ready === "closed" || signal.aborted || child.closed) return "abandoned";
    options.commit({ window: child, stopMirroringStyles }, ready[0]);
    committed = true;
    return "opened";
  } finally {
    signal.removeEventListener("abort", close);
    // Also when `load` or `commit` throws.
    if (!committed) {
      stopMirroringStyles();
      closePopoutWindow(child);
    }
  }
}
