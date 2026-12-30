import type { OperationsCapabilities } from "@t3tools/contracts/operations/common";

export const capabilities = {
  read: true,
  views: ["overview", "kanban", "workers", "blockers"],
  hostSourcesConfigured: false,
  hostSourcesAvailable: [],
  interactiveActions: false,
  feed: true,
} satisfies OperationsCapabilities;
