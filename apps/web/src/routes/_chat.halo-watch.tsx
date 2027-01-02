import { createFileRoute } from "@tanstack/react-router";
import { HaloWatchPage } from "../components/haloWatch/HaloWatchPage";

export const Route = createFileRoute("/_chat/halo-watch")({
  validateSearch: (raw: Record<string, unknown>): { env?: string } =>
    typeof raw.env === "string" && raw.env !== "" ? { env: raw.env } : {},
  component: HaloWatchPage,
});
