import type { OperationsCapabilities } from "@t3tools/contracts";

export const capabilities = {
  read: true,
  views: ["overview", "kanban", "workers", "blockers"],
  hostSourcesConfigured: false,
  hostSourcesAvailable: [],
  interactiveActions: false,
} satisfies OperationsCapabilities;
