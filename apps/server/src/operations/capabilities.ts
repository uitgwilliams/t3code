import type { OperationsCapabilities } from "@t3tools/contracts";

export const capabilities = {
  read: true,
  views: ["overview"],
  hostSourcesConfigured: false,
  hostSourcesAvailable: [],
  interactiveActions: false,
} satisfies OperationsCapabilities;
