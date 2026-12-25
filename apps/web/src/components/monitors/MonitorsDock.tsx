import { useLocation, useMatches, useRouter } from "@tanstack/react-router";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { useResizeDrag } from "../../hooks/useResizeDrag";
import { requestWorkspaceContentFocus } from "../../lib/workspaceFocus";
import { observeResize } from "../../lib/observeResize";
import { useMonitorsPopoutStore } from "../../monitorsPopoutStore";
import { rememberMonitorsTab, toggleMonitorsDock, useMonitorsUiStore } from "../../monitorsUiStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { registerCommands } from "../../shortcuts/dispatcher";
import { isThreadPoppedOut, useThreadPopout } from "../../threadPopoutStore";
import { resolveThreadRouteRef } from "../../threadRoutes";
import { RightPanelResizeHandle } from "../preview/RightPanelResizeHandle";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";
import { usePopOutMonitors } from "./MonitorsPopout";
import { MonitorsWorkspace } from "./MonitorsWorkspace";
import { monitorsDockBounds, threadPanelTakesEdge, useMonitorsAccess } from "./monitors.logic";

export function MonitorsDock({ viewport }: { viewport: number }) {
  const gt = useGT();
  const router = useRouter();
  const access = useMonitorsAccess();
  const enabled = access.environmentId !== null;
  const poppedOut = useMonitorsPopoutStore((state) => state.popout !== null);
  const popOut = usePopOutMonitors();
  const ref = resolveThreadRouteRef(
    useMatches({ select: (matches) => matches.at(-1)?.params }) ?? {},
  );
  const popout = useThreadPopout(ref);
  const maximized = useRightPanelStore((state) => {
    if (popout) return false;
    const panel = selectThreadRightPanelState(state.byThreadKey, ref);
    return panel.isOpen && panel.maximized === true;
  });
  const expanded = useLocation({ select: ({ pathname }) => /^\/monitors\/?$/.test(pathname) });
  const mode = useMonitorsUiStore((state) => state.mode);
  const savedWidth = useMonitorsUiStore((state) => state.width);
  const tab = useMonitorsUiStore((state) => state.tab);
  const [workspaceWidth, setWorkspaceWidth] = useState(viewport);
  const { overlay, full, max } = monitorsDockBounds(viewport, maximized ? 0 : workspaceWidth);
  const width = Math.min(savedWidth, max);
  const close = () => {
    useMonitorsUiStore.setState({ mode: "off" });
    if (!overlay) requestWorkspaceContentFocus(document);
  };
  const observeWorkspace = (node: HTMLDivElement | null) => {
    const shell = node?.parentElement;
    if (!shell) return;
    const gap = shell.querySelector<HTMLElement>('[data-slot="sidebar-gap"]');
    const measure = () => setWorkspaceWidth(shell.clientWidth - (gap?.clientWidth ?? 0));
    measure();
    const stopShell = observeResize(shell, measure);
    const stopGap = gap && observeResize(gap, measure);
    return () => {
      stopShell();
      stopGap?.();
    };
  };
  const {
    cancel: _cancel,
    refresh: _refresh,
    ...handlers
  } = useResizeDrag<HTMLElement>((event) => {
    const panel = event.currentTarget.parentElement;
    return {
      width,
      edge: "left",
      bounds: { min: 360, max },
      cancelOnInterrupt: true,
      resize: (value) => {
        if (panel) panel.style.width = `${value}px`;
        return value;
      },
      finish: (value, moved) => {
        if (moved) useMonitorsUiStore.setState({ width: value });
      },
      cleanup: () => {
        if (panel) panel.style.width = `${width}px`;
      },
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers shell commands and listens for thread panel actions
  useEffect(() => {
    // With a window of its own the key raises it, from any page and through a dropped connection.
    if (!poppedOut && (!enabled || expanded)) return;
    const currentThread = () => resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
    const unregister = registerCommands({
      "monitors.toggle": (event) => {
        event.preventDefault();
        toggleMonitorsDock();
      },
    });
    const unsubscribe = useRightPanelStore.subscribe((next, previous) => {
      if (useMonitorsUiStore.getState().mode !== "docked") return;
      const ref = currentThread();
      if (!ref || isThreadPoppedOut(ref)) return;
      const key = scopedThreadKey(ref);
      const before = selectThreadRightPanelState(previous.byThreadKey, ref);
      const after = selectThreadRightPanelState(next.byThreadKey, ref);
      const activated =
        next.userActionRevisionByThreadKey[key] !== previous.userActionRevisionByThreadKey[key];
      if (threadPanelTakesEdge(before, after, activated))
        useMonitorsUiStore.setState({ mode: "off" });
    });
    return () => {
      unregister();
      unsubscribe();
    };
  }, [enabled, expanded, poppedOut, router]);

  if (!enabled || mode !== "docked" || expanded) return null;
  const content = (
    <MonitorsWorkspace
      {...access}
      tab={tab}
      onTab={rememberMonitorsTab}
      expanded={false}
      onClose={close}
      onPopOut={popOut && (() => popOut())}
      onSwitch={
        full
          ? undefined
          : () =>
              void router.navigate({
                to: "/monitors",
                search: { tab },
                state: { monitorsReturn: true },
              })
      }
    />
  );
  return (
    <>
      <div ref={observeWorkspace} data-monitors-overlay={overlay ? "" : undefined} hidden />
      {overlay ? (
        <Sheet
          open
          onOpenChange={(open) => {
            if (!open) close();
          }}
        >
          <SheetPopup
            showCloseButton={false}
            className="max-w-none max-[760px]:w-full"
            style={full ? undefined : { width }}
          >
            <SheetTitle className="sr-only">{gt`Monitors`}</SheetTitle>
            {content}
          </SheetPopup>
        </Sheet>
      ) : (
        <aside
          data-monitors-inline
          aria-label={gt`Monitors`}
          className="relative h-full shrink-0 border-l"
          style={{ width }}
        >
          <RightPanelResizeHandle
            handlers={handlers}
            tabIndex={0}
            label={gt`Resize Monitors`}
            aria-valuemin={360}
            aria-valuemax={max}
            aria-valuenow={width}
            onKeyDown={(event) => {
              const target = { ArrowLeft: width + 16, ArrowRight: width - 16, Home: 360, End: max }[
                event.key
              ];
              if (target === undefined) return;
              event.preventDefault();
              useMonitorsUiStore.setState({ width: Math.max(360, Math.min(max, target)) });
            }}
          />
          {content}
        </aside>
      )}
    </>
  );
}
