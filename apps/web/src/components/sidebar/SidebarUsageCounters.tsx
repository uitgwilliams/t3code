import { useAtomValue } from "@effect/atom-react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import { usageWindowLabel } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useLocale, useMessages } from "gt-react";
import type { MouseEvent, ReactNode } from "react";

import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import { environmentPresentations } from "../../state/presentation";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  nextSidebarUsageReset,
  sidebarUsageCounters,
  sidebarUsagePins,
  useSidebarUsagePreferences,
  visibleSidebarUsageCounters,
} from "../usage/sidebarUsagePreferences";
import { usageResetLabel } from "../usage/usageResetCopy";

const DRAG_MODIFIERS = [restrictToHorizontalAxis];

function Counter({
  counter,
  spent,
  autoOrder,
  onClick,
}: {
  readonly counter: ReturnType<typeof sidebarUsageCounters>[number];
  readonly spent: boolean;
  readonly autoOrder: boolean;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: counter.id,
    disabled: autoOrder,
  });
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const provider = providerClients.get(counter.driver)?.label ?? counter.driver;
  const percent = new Intl.NumberFormat(locale, { style: "percent" }).format(
    (spent ? counter.window.usedPercent : counter.window.remainingPercent) / 100,
  );
  const label = spent
    ? gt("{provider} · {window} · {percent} spent", {
        provider,
        window: usageWindowLabel(counter.window, m),
        percent,
      })
    : gt("{provider} · {window} · {percent} remaining", {
        provider,
        window: usageWindowLabel(counter.window, m),
        percent,
      });
  const nowMinute = useNowMinute();
  const reset = nextSidebarUsageReset(counter.window, Date.parse(`${nowMinute}Z`));
  const resetsAt = reset ? formatDateTimeTimestamp(reset, timestampFormat) : "";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            ref={setNodeRef}
            type="button"
            {...(autoOrder ? undefined : attributes)}
            {...listeners}
            aria-label={label}
            onClick={onClick}
            onKeyDown={(event) => {
              openContextMenuFromKeyboard(event);
              if (!event.defaultPrevented) listeners?.onKeyDown?.(event);
            }}
            style={{
              transform: CSS.Translate.toString(transform),
              transition,
              zIndex: isDragging ? 1 : undefined,
            }}
            className="relative flex h-8 min-w-13 shrink-0 touch-none items-center justify-center gap-1 rounded-md px-1.5 text-xs whitespace-nowrap tabular-nums text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ProviderInstanceIcon
              driverKind={counter.driver}
              displayName={provider}
              className="pointer-events-none size-3.5 grayscale"
              iconClassName="size-3.5"
            />
            {percent}
          </button>
        }
      />
      <TooltipPopup side="top">
        <div>{label}</div>
        {resetsAt && <div>{usageResetLabel(resetsAt, m)}</div>}
      </TooltipPopup>
    </Tooltip>
  );
}

export function SidebarUsageCounters({
  onClick,
  fallback,
}: {
  readonly onClick: () => void;
  readonly fallback: ReactNode;
}) {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const [preferences, setPreferences] = useSidebarUsagePreferences();
  const accounts = collectLimitAccounts(presentations);
  const checkedAt = accounts.reduce(
    (latest, account) => Math.max(latest, Date.parse(account.limits.checkedAt) || 0),
    0,
  );
  const counters = sidebarUsageCounters(collectLimitPools(accounts, checkedAt));
  const visible = visibleSidebarUsageCounters(counters, preferences);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: {
        start: ["Space"],
        end: ["Space"],
        cancel: ["Escape"],
      },
    }),
  );

  async function handleContextMenu(event: MouseEvent<HTMLLIElement>) {
    event.preventDefault();
    const api = readLocalApi();
    if (!api) return;
    const position = { x: event.clientX, y: event.clientY };
    const source = contextMenuSourceOf(event);
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          {
            id: "auto-order",
            label: gt("Auto-order by remaining"),
            checked: preferences.autoOrder,
          },
        ],
        position,
        source,
      ),
    );
    if (clicked._tag === "Success" && clicked.value === "auto-order") {
      setPreferences((current) => ({ ...current, autoOrder: !current.autoOrder }));
    }
  }

  if (visible.length === 0) return fallback;
  return (
    <SidebarMenuItem
      className="min-w-0 flex-1 overflow-x-auto"
      onContextMenu={(event) => void handleContextMenu(event)}
    >
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={DRAG_MODIFIERS}
        onDragEnd={({ active, over }) => {
          if (!over || active.id === over.id) return;
          setPreferences((current) => {
            if (current.autoOrder) return current;
            const order = sidebarUsagePins(counters, current);
            const from = order.indexOf(String(active.id));
            const to = order.indexOf(String(over.id));
            return from < 0 || to < 0 ? current : { ...current, pins: arrayMove(order, from, to) };
          });
        }}
      >
        <SortableContext
          items={visible.map(({ id }) => id)}
          strategy={horizontalListSortingStrategy}
        >
          <div className="flex w-max min-w-full items-center gap-0.5">
            {visible.map((counter) => (
              <Counter
                key={counter.id}
                counter={counter}
                spent={preferences.spent}
                autoOrder={preferences.autoOrder}
                onClick={onClick}
              />
            ))}
          </div>
        </SortableContext>
      </DndContext>
    </SidebarMenuItem>
  );
}
