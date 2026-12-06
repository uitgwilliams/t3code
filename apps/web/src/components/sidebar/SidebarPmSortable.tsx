import { DndContext, pointerWithin, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { useEnvironmentScope } from "../../state/session";

export function SidebarPmList(props: {
  order: string[];
  heading: string;
  distance: number;
  children: ReactNode;
  onReorder: (activeId: string, overId: string) => void;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: props.distance } }),
  );
  const sortableIds = props.order.map(pmSortableId);
  const sortableKeys = new Set(sortableIds);
  return (
    <li data-sidebar-pm-list className="list-none">
      <div className="px-2 pt-1.5 pb-1 text-xs font-medium text-sidebar-muted-foreground">
        {props.heading}
      </div>
      <DndContext
        sensors={sensors}
        collisionDetection={(args) =>
          pointerWithin({
            ...args,
            droppableContainers: args.droppableContainers.filter(({ id }) =>
              sortableKeys.has(String(id)),
            ),
          })
        }
        modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
        onDragEnd={({ active, over }) => {
          if (over !== null) props.onReorder(String(active.id).slice(3), String(over.id).slice(3));
        }}
      >
        <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
          <ul role="presentation" className="flex flex-col gap-px">
            {props.children}
          </ul>
        </SortableContext>
      </DndContext>
    </li>
  );
}

const pmSortableId = (id: string) => `pm:${id}`;

export function SidebarPmSortable(props: {
  id: string;
  environmentId: EnvironmentId;
  sortableDisabled: boolean;
  locked: boolean;
  children: ReactNode;
}) {
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const { setNodeRef, isDragging, transform, transition, listeners } = useSortable({
    id: pmSortableId(props.id),
    disabled: {
      draggable: props.sortableDisabled || !canOperate,
      droppable: props.locked,
    },
  });
  return (
    <li
      ref={setNodeRef}
      data-sidebar-pm-group={props.id}
      className={isDragging ? "relative z-20 list-none" : "list-none"}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
      onPointerDown={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("[data-sidebar-row]")?.getAttribute("data-sidebar-row") === props.id
        ) {
          listeners?.onPointerDown?.(event);
        }
      }}
    >
      <ul role="presentation" className="flex flex-col gap-px">
        {props.children}
      </ul>
    </li>
  );
}
