import { createFileRoute } from "@tanstack/react-router";
import { useEffect } from "react";
import { MonitorsWorkspace } from "../components/monitors/MonitorsWorkspace";
import { useMonitorsAccess } from "../components/monitors/monitors.logic";
import { useNavigateToMainApp } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { useMonitorsUiStore } from "../monitorsUiStore";

export const Route = createFileRoute("/_chat/monitors")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: typeof search.tab === "string" && search.tab.length > 0 ? search.tab : "overview",
  }),
  component: MonitorsPage,
});

function MonitorsPage() {
  const { tab } = Route.useSearch();
  const navigate = Route.useNavigate();
  const back = useNavigateToMainApp();
  const access = useMonitorsAccess();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the URL selection for the dock
  useEffect(() => {
    useMonitorsUiStore.setState({ mode: "expanded", tab });
  }, [tab]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles the app-wide mode when this page is left
  useEffect(
    () => () => {
      if (useMonitorsUiStore.getState().mode === "expanded")
        useMonitorsUiStore.setState({ mode: "off" });
    },
    [],
  );
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <MonitorsWorkspace
        {...access}
        expanded
        tab={tab}
        onTab={(tab) => void navigate({ search: { tab }, replace: true })}
        onClose={() => void back()}
        onSwitch={
          access.environmentId
            ? () => {
                useMonitorsUiStore.setState({ mode: "docked" });
                void back();
              }
            : undefined
        }
      />
    </SidebarInset>
  );
}
