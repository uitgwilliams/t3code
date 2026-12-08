import {
  resolveSidebarRowLayout,
  WEB_DEFAULT_CARD_STORED_LAYOUT,
} from "@t3tools/client-runtime/thread-row-layout";

export * from "@t3tools/client-runtime/thread-row-layout";

export const DEFAULT_THREAD_CARD_LAYOUT = resolveSidebarRowLayout(
  {},
  WEB_DEFAULT_CARD_STORED_LAYOUT,
);
