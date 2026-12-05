import { createFileRoute } from "@tanstack/react-router";
import { MonitorPanel } from "../components/systemMonitor/SystemMonitor";
export const Route = createFileRoute("/_chat/system-monitor")({ component: MonitorPanel });
