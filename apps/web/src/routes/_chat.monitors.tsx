import { createFileRoute } from "@tanstack/react-router";
import { useEffect } from "react";
import { MonitorsWorkspace } from "../components/monitors/MonitorsWorkspace";
import { useMonitorsAccess } from "../components/monitors/monitors.logic";
import {
  PoppedOutMonitorsState,
  useLeaveMonitorsPage,
  usePopOutMonitors,
} from "../components/monitors/MonitorsPopout";
import { SidebarInset } from "../components/ui/sidebar";
import { closeMonitorsPopout, useMonitorsPopoutStore } from "../monitorsPopoutStore";
import { rememberMonitorsTab, useMonitorsUiStore } from "../monitorsUiStore";

export const Route = createFileRoute("/_chat/monitors")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: typeof search.tab === "string" && search.tab.length > 0 ? search.tab : "overview",
  }),
  component: MonitorsPage,
});

function MonitorsPage() {
  const { tab } = Route.useSearch();
  const navigate = Route.useNavigate();
  const back = useLeaveMonitorsPage();
  const popOut = usePopOutMonitors();
  const poppedOut = useMonitorsPopoutStore((state) => state.popout !== null);
  const access = useMonitorsAccess();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the URL selection for the dock
  useEffect(() => {
    // The pop-out owns the selection while it is open.
    if (useMonitorsPopoutStore.getState().popout === null) rememberMonitorsTab(tab);
  }, [tab]);
  if (poppedOut) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden">
        <PoppedOutMonitorsState
          onBringBack={() => {
            const search = { tab: useMonitorsUiStore.getState().tab };
            void navigate({ search, state: (previous) => previous, replace: true });
            closeMonitorsPopout();
          }}
        />
      </SidebarInset>
    );
  }
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <MonitorsWorkspace
        {...access}
        expanded
        tab={tab}
        onTab={(tab) =>
          void navigate({ search: { tab }, state: (previous) => previous, replace: true })
        }
        onClose={back}
        onPopOut={access.environmentId && popOut ? () => popOut(back) : undefined}
        onSwitch={
          access.environmentId
            ? () => {
                useMonitorsUiStore.setState({ mode: "docked" });
                back();
              }
            : undefined
        }
      />
    </SidebarInset>
  );
}
