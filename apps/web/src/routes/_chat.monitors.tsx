import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { MonitorsWorkspace } from "../components/monitors/MonitorsWorkspace";
import { useMonitorsAccess } from "../components/monitors/monitors.logic";
import { useNavigateToMainApp } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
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
  const router = useRouter();
  const backToMain = useNavigateToMainApp();
  const back = () => {
    if (router.state.location.state.monitorsReturn && router.history.canGoBack()) {
      router.history.back();
    } else {
      void backToMain();
    }
  };
  const access = useMonitorsAccess();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the URL selection for the dock
  useEffect(() => {
    rememberMonitorsTab(tab);
  }, [tab]);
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
