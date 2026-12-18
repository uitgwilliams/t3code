import { useEffect, type ComponentProps } from "react";
import { SidebarGroup, useSidebarVisibility } from "../ui/sidebar";

export function createSidebarListHover() {
  let snapshot = { hovering: false };
  const listeners = new Set<() => void>();
  return {
    get hovering() {
      return snapshot.hovering;
    },
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: boolean) => {
      if (snapshot.hovering === next) return;
      snapshot = { hovering: next };
      if (!next) {
        listeners.forEach((listener) => listener());
      }
    },
  };
}

export type SidebarListHover = ReturnType<typeof createSidebarListHover>;

export function SidebarListHoverGroup({
  hover,
  ...props
}: ComponentProps<typeof SidebarGroup> & { hover: SidebarListHover }) {
  const visible = useSidebarVisibility();
  // Clear hover when the sheet closes or the list disappears without a pointerleave.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize pointer state with sidebar visibility
  useEffect(() => {
    if (!visible) hover.set(false);
    return () => hover.set(false);
  }, [hover, visible]);
  return (
    <SidebarGroup
      {...props}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") hover.set(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") hover.set(false);
      }}
    />
  );
}
