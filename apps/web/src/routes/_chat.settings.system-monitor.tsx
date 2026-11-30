import { createFileRoute } from "@tanstack/react-router";
import { MonitorSettings } from "../components/systemMonitor/MonitorSettings";
export const Route = createFileRoute("/_chat/settings/system-monitor")({
  component: MonitorSettings,
});
