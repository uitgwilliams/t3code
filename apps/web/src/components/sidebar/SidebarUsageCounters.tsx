import { useAtomValue } from "@effect/atom-react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import {
  collectLimitAccounts,
  collectLimitPools,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { formatDuration, usageWindowLabel } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useLocale, useMessages } from "gt-react";
import type { MouseEvent, ReactNode } from "react";

import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useNowMinute } from "../../hooks/useNowMinute";
import { readLocalApi } from "../../localApi";
import { environmentPresentations } from "../../state/presentation";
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

function CounterReset({ window }: { readonly window: LimitPoolWindow }) {
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}Z`);
  const reset = nextSidebarUsageReset(window, now);
  if (!reset) return null;

  const remaining = Date.parse(reset) - now;
  return (
    <div>
      {remaining < 60_000
        ? gt`Resets momentarily`
        : gt`Resets in ${{ duration: formatDuration(remaining, m) }}`}
    </div>
  );
}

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
  const provider = providerClients.get(counter.driver)?.label ?? counter.driver;
  const value = Math.max(
    0,
    Math.min(100, spent ? counter.window.usedPercent : counter.window.remainingPercent),
  );
  const percent = new Intl.NumberFormat(locale, { style: "percent" }).format(value / 100);
  const label = spent
    ? gt`${{ provider }} · ${{ window: usageWindowLabel(counter.window, m) }} · ${{ percent }} spent`
    : gt`${{ provider }} · ${{ window: usageWindowLabel(counter.window, m) }} · ${{ percent }} remaining`;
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
            className="relative grid size-8 shrink-0 touch-none place-items-center rounded-md text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 30 30"
              fill="none"
              strokeWidth="2"
              className="pointer-events-none absolute size-[30px]"
            >
              <circle cx="15" cy="15" r="12.5" className="stroke-border" />
              {value > 0 && (
                // Shorten the dash above 84% so round ends keep a visible gap that fills at each step.
                <circle
                  cx="15"
                  cy="15"
                  r="12.5"
                  pathLength="100"
                  transform="rotate(-90 15 15)"
                  strokeDasharray={`${value > 84 && value < 100 ? 84 + (value - 84) * 0.85 : value} 100`}
                  strokeLinecap="round"
                  className="stroke-muted-foreground"
                />
              )}
            </svg>
            <ProviderInstanceIcon
              driverKind={counter.driver}
              displayName={provider}
              className="pointer-events-none size-[13px] grayscale"
              iconClassName="size-[13px]"
            />
          </button>
        }
      />
      <TooltipPopup side="top">
        <div>{spent ? gt`${{ percent }} spent` : gt`${{ percent }} remaining`}</div>
        <CounterReset window={counter.window} />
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
            label: gt`Auto-order by remaining`,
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
      className="me-auto max-w-full flex-none"
      onContextMenu={(event) => void handleContextMenu(event)}
    >
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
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
        <SortableContext items={visible.map(({ id }) => id)} strategy={rectSortingStrategy}>
          <div className="flex flex-wrap items-center gap-0.5">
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
