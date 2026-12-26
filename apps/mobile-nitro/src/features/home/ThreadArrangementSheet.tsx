import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  getThreadListOrderedSection,
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
  threadListInboxReturns,
  splitThreadListLeadThreads,
} from "@t3tools/client-runtime/state/thread-list";
import {
  createThreadMovePlanner,
  threadDragAction,
  type ThreadMoveDestination,
} from "@t3tools/client-runtime/state/thread-order";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import { msg, part, plural } from "gt-i18n";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import {
  AnimationCurve,
  GestureRecognizerState,
  PanGestureRecognizer,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
  type ViewRef,
} from "nitro-ui-renderer";
import type { ScrollViewContent as ScrollViewContentRef } from "nitro-ui-renderer/hybrids";
import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import {
  environmentServerConfigsAtom,
  threadListEnvironmentsAtom,
  useThreadListNow,
} from "../../state/threadList.ts";
import {
  showMoreOlderSettled,
  useOlderSettledShelf,
  useOlderSettledShelfGrowth,
} from "../../state/olderSettledShelf.ts";
import { pendingThreadOrderAtom, threadDropBusyAtom } from "../../state/threadOrder.ts";
import {
  steadyNavigationThreadShellsAtom,
  steadyShellsHoldingEnvironmentIdsAtom,
  useLiveThreadRows,
  environmentProjects,
} from "../../state/threads.ts";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { threadDragGapOffset } from "./threadDragGap.ts";
import { moveThread, movePm } from "./threadListActions.ts";
import { createPmMovePlanner, type PmDropTarget } from "@t3tools/client-runtime/state/pm-order";

const ROW_HEIGHT = 60;
const HEADER_HEIGHT = 44;

const keyOf = (thread: EnvironmentThreadShell) => `${thread.environmentId}:${thread.id}`;
type Section = "pms" | "pinned" | "active" | "snoozed" | "settled";
type Destination = Exclude<ThreadMoveDestination, string> | PmDropTarget;

type Row = {
  readonly key: string;
  readonly section: Section;
  readonly thread?: EnvironmentThreadShell;
  readonly more?: true;
  readonly offset: number;
  readonly height: number;
};

type Drag = {
  readonly orderVersion: string;
  readonly sourceSection: Section;
  readonly thread: EnvironmentThreadShell;
  readonly startY: number;
  destination: Destination | null;
};

const SECTION_LABELS = {
  pms: msg({ context: "sidebar section" })`PMs`,
  pinned: msg({ context: "thread list section" })`Pinned`,
  active: msg({ context: "thread list section" })`Active`,
  snoozed: msg({ context: "thread list section" })`Snoozed`,
  settled: msg({ context: "thread list section" })`Settled`,
} as const;

function ArrangementRow(props: {
  readonly height: number;
  readonly offset: number;
  readonly lifted: boolean;
  readonly dragging: boolean;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const viewRef = useRef<ViewRef | null>(null);
  const { offset, dragging } = props;

  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    if (dragging) {
      view.animate(0.16, AnimationCurve.EaseOut, () => {
        view.setTranslation(0, offset, 0);
      });
    } else {
      view.setTranslation(0, offset, 0);
    }
  }, [offset, dragging]);

  return (
    <View ref={viewRef} layout={{ height: props.height }} style={{ opacity: props.lifted ? 0 : 1 }}>
      <View
        layout={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 20,
          paddingRight: 12,
        }}
      >
        {props.children}
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
    </View>
  );
}

function DragHandle(props: {
  readonly disabled: boolean;
  readonly containerRef: { readonly current: ViewRef | null };
  readonly onStart: () => void;
  readonly onMove: (translationY: number) => void;
  readonly onEnd: (cancelled: boolean) => void;
  readonly menuItems: ReadonlyArray<MenuEntry>;
  readonly onMenuSelect: (id: string) => void;
}) {
  const theme = useTheme();
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  const gestureRecognizers = useMemo(() => {
    if (props.disabled) return [];
    const pan = new PanGestureRecognizer();
    pan.minimumNumberOfTouches = 1;
    pan.maximumNumberOfTouches = 1;
    pan.onPan = (recognizer, view) => {
      const parent = latest.current.containerRef.current ?? view;
      switch (recognizer.state) {
        case GestureRecognizerState.Began:
          latest.current.onStart();
          break;
        case GestureRecognizerState.Changed:
          latest.current.onMove(recognizer.translation(parent).y);
          break;
        case GestureRecognizerState.Ended:
          latest.current.onMove(recognizer.translation(parent).y);
          latest.current.onEnd(false);
          break;
        case GestureRecognizerState.Cancelled:
        case GestureRecognizerState.Failed:
          latest.current.onEnd(true);
          break;
      }
    };
    return [pan];
  }, [props.disabled]);

  const handle = (
    <View
      gestureRecognizers={gestureRecognizers}
      layout={{
        width: 48,
        height: 48,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{ opacity: props.disabled ? 0.3 : 1 }}
    >
      <Icon name="line.3.horizontal" size={20} color={theme.muted} />
    </View>
  );

  if (props.disabled || props.menuItems.length === 0) return handle;
  return (
    <ContextMenu items={props.menuItems} onSelect={props.onMenuSelect}>
      {handle}
    </ContextMenu>
  );
}

/**
 * apps/mobile's ThreadArrangementSheet: drag-and-drop thread arrangement across Pinned, Active,
 * Snoozed, and Settled sections. PMs can be reordered, with Desk fixed first.
 */
export function ThreadArrangementSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  // Moves plan from the server's rows, so the sheet lists them as they come.
  useLiveThreadRows();
  const holdingEnvironmentIds = useAtomValue(steadyShellsHoldingEnvironmentIdsAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const pendingOrder = useAtomValue(pendingThreadOrderAtom);
  const dropBusy = useAtomValue(threadDropBusyAtom);
  const {
    workingShelfEnabled,
    boringSidebarEnabled,
    sidebarPmSortOrder,
    sidebarPmKeepInactiveAtBottom,
  } = useAtomValue(preferencesAtom);
  const now = useThreadListNow(threads);
  const [expanded, setExpanded] = useState({ snoozed: false, settled: false });
  const [settledVisibleCount, setSettledVisibleCount] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);
  // Older settled threads load in pages, as in the thread list.
  const olderSettledScopes = useMemo(
    () => [...configs.keys()].map((environmentId) => ({ environmentId, projectIds: null })),
    [configs],
  );
  const olderSettledShelf = useOlderSettledShelf({
    scopes: olderSettledScopes,
    expanded: expanded.settled,
    visibleCount: settledVisibleCount,
  });

  const sections = useMemo(() => {
    const pmSort = { sidebarPmSortOrder, sidebarPmKeepInactiveAtBottom };
    const { pms, ordinaryThreads, deskKeys, idlePmSortKeys } = splitThreadListLeadThreads({
      projects,
      threads,
      now,
      pmSort,
    });
    const planPmMove = createPmMovePlanner({
      pms,
      threads,
      projects,
      deskKeys,
      inactivePmKeys: idlePmSortKeys,
      preferences: pmSort,
      writableEnvironmentIds: listEnvironments.pinReorderEnvironmentIds,
    });
    const shared = {
      threads: ordinaryThreads,
      now,
      pendingOrder,
    };
    const pinned = getThreadListOrderedSection({ ...shared, section: "pinned" });
    const active = getThreadListOrderedSection({ ...shared, section: "active" });
    const visible = new Set([...pinned, ...active].map(keyOf));
    const parked = ordinaryThreads.filter(
      (thread) => thread.archivedAt === null && !visible.has(keyOf(thread)),
    );
    return {
      pms,
      deskKeys,
      planPmMove,
      pinned,
      active: boringSidebarEnabled
        ? sortWorkingThreadsBySend(active)
        : workingShelfEnabled
          ? sortInboxThreadsByReturn(active, threadListInboxReturns.returnedAt, threads)
          : active,
      snoozed: parked.filter((thread) => effectiveSnoozed(thread, { now })),
      settled: sortSettledThreads(parked.filter((thread) => !effectiveSnoozed(thread, { now }))),
    };
  }, [
    threads,
    projects,
    now,
    pendingOrder,
    workingShelfEnabled,
    sidebarPmSortOrder,
    sidebarPmKeepInactiveAtBottom,
    boringSidebarEnabled,
    listEnvironments.pinReorderEnvironmentIds,
  ]);

  const { isListed: isListedSettled, unloadedCount: countUnloadedSettled } = olderSettledShelf;
  const listedSettled = useMemo(
    () => sections.settled.filter(isListedSettled),
    [sections.settled, isListedSettled],
  );
  const olderSettledFailed = useOlderSettledShelfGrowth(olderSettledShelf, listedSettled);
  const visibleSettled = listedSettled.slice(0, settledVisibleCount);
  const settledCount = sections.settled.length + countUnloadedSettled(threads);
  const activeAutoSorted = workingShelfEnabled || boringSidebarEnabled;

  const planners = useMemo(() => {
    const planner = (section: "pinned" | "active") => {
      const reorderable =
        section === "pinned"
          ? listEnvironments.pinReorderEnvironmentIds
          : activeAutoSorted
            ? new Set<EnvironmentId>()
            : listEnvironments.activeReorderEnvironmentIds;
      return createThreadMovePlanner({
        ordered: sections[section],
        allThreads: threads,
        section,
        reorderableEnvironmentIds: new Set(
          [...reorderable].filter((id) => !holdingEnvironmentIds.has(id)),
        ),
      });
    };
    return { pinned: planner("pinned"), active: planner("active") };
  }, [sections, threads, listEnvironments, activeAutoSorted, holdingEnvironmentIds]);

  const rows = useMemo(() => {
    const result: Row[] = [];
    let offset = 0;
    for (const section of ["pms", "pinned", "active", "snoozed", "settled"] as const) {
      if ((section === "pms" || section === "snoozed") && sections[section].length === 0) continue;
      result.push({ key: section, section, offset, height: HEADER_HEIGHT });
      offset += HEADER_HEIGHT;
      if ((section === "snoozed" || section === "settled") && !expanded[section]) continue;
      for (const thread of section === "settled" ? visibleSettled : sections[section]) {
        result.push({ key: keyOf(thread), section, thread, offset, height: ROW_HEIGHT });
        offset += ROW_HEIGHT;
      }
      if (section === "settled" && settledCount > visibleSettled.length) {
        result.push({ key: "settled-more", section, more: true, offset, height: ROW_HEIGHT });
        offset += ROW_HEIGHT;
      }
    }
    return result;
  }, [sections, expanded, visibleSettled, settledCount]);

  const containerRef = useRef<ViewRef | null>(null);
  const contentRef = useRef<ScrollViewContentRef | null>(null);
  const previewRef = useRef<ViewRef | null>(null);
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Drag | null>(null);
  const latest = useRef({
    rows,
    planners,
    configs,
    activeAutoSorted,
    planPmMove: sections.planPmMove,
  });
  const orderVersion = rows
    .map(
      (row) => `${row.key}:${row.height}:${row.thread?.pinOrderKey}:${row.thread?.activeOrderKey}`,
    )
    .join("|");

  useLayoutEffect(() => {
    latest.current = { rows, planners, configs, activeAutoSorted, planPmMove: sections.planPmMove };
    if (drag.current !== null && drag.current.orderVersion !== orderVersion) {
      drag.current = null;
    }
  });

  const stop = () => {
    drag.current = null;
    setPreview(null);
  };

  const currentGeometry = () => {
    const containerFrame = containerRef.current?.getFrameInWindow();
    const contentFrame = contentRef.current?.getFrameInWindow();
    const height = containerFrame?.height ?? 600;
    const scrollOffset =
      containerFrame !== undefined && contentFrame !== undefined
        ? Math.max(0, containerFrame.y - contentFrame.y)
        : 0;
    return { height, scrollOffset };
  };

  const update = (translationY: number) => {
    const current = drag.current;
    if (current === null) return;
    const { height, scrollOffset } = currentGeometry();
    const y = current.startY + translationY;
    const clampedY = Math.max(0, Math.min(height - ROW_HEIGHT, y - ROW_HEIGHT / 2));
    previewRef.current?.setTranslation(0, clampedY, 0);
    const contentY = Math.max(0, y + scrollOffset);
    const currentRows = latest.current.rows;
    const target =
      currentRows.find((row) => contentY < row.offset + row.height) ?? currentRows.at(-1);
    let destination: Destination | null = null;
    if (
      target?.thread &&
      y >= 0 &&
      y <= height &&
      current.sourceSection === "pms" &&
      target.section === "pms"
    ) {
      const candidate: PmDropTarget = {
        section: "pms",
        targetId: target.key,
        placement: contentY < target.offset + target.height / 2 ? "before" : "after",
      };
      if (latest.current.planPmMove(keyOf(current.thread), candidate)) destination = candidate;
    } else if (
      target &&
      y >= 0 &&
      y <= height &&
      current.sourceSection !== "pms" &&
      (target.section === "pinned" || target.section === "active" || target.section === "settled")
    ) {
      const candidate: Destination = {
        section: target.section,
        targetId: target.thread ? target.key : null,
        placement:
          !target.thread || contentY < target.offset + target.height / 2 ? "before" : "after",
      };
      if (
        target.section === "settled" ||
        (target.section === "active" && latest.current.activeAutoSorted)
      ) {
        if (
          current.sourceSection !== target.section &&
          latest.current.configs.has(current.thread.environmentId)
        ) {
          destination = { section: target.section, targetId: null, placement: "before" };
        }
      } else if (
        latest.current.planners[target.section](keyOf(current.thread), candidate) !== null
      ) {
        destination = candidate;
      }
    }
    if (
      current.destination?.targetId !== destination?.targetId ||
      current.destination?.section !== destination?.section ||
      current.destination?.placement !== destination?.placement
    ) {
      current.destination = destination;
      setPreview({ ...current });
    }
  };

  const start = (row: Row) => {
    if (!row.thread || sections.deskKeys.has(row.key) || drag.current !== null) return;
    impactHaptic();
    const { scrollOffset } = currentGeometry();
    drag.current = {
      orderVersion,
      sourceSection: row.section,
      thread: row.thread,
      startY: row.offset + row.height / 2 - scrollOffset,
      destination: null,
    };
    setPreview({ ...drag.current });
    requestAnimationFrame(() => update(0));
  };

  const finish = (cancelled: boolean) => {
    const current = drag.current;
    if (cancelled || !current?.destination) {
      stop();
      return;
    }
    drag.current = null;
    void moveArrangedThread(current.thread, current.destination, current.sourceSection).finally(
      stop,
    );
  };

  function moveArrangedThread(
    thread: EnvironmentThreadShell,
    destination: Destination | "up" | "down",
    sourceSection: Section,
  ) {
    if (sourceSection === "pms") {
      const target =
        typeof destination === "string" || destination.section === "pms" ? destination : null;
      const plan = target === null ? null : sections.planPmMove(keyOf(thread), target);
      return plan === null ? Promise.resolve(false) : movePm(plan);
    }
    return typeof destination === "string" || destination.section !== "pms"
      ? moveThread(thread, destination)
      : Promise.resolve(false);
  }
  const visiblePreview = preview?.orderVersion === orderVersion ? preview : null;
  const lastRow = rows.at(-1);
  const contentHeight = (lastRow ? lastRow.offset + lastRow.height : 0) + Math.max(bottomInset, 24);
  const sourceRow = visiblePreview
    ? rows.find((row) => row.key === keyOf(visiblePreview.thread))
    : undefined;
  const destination = visiblePreview?.destination;
  const targetRow = destination
    ? rows.find(
        (row) =>
          row.section === destination.section &&
          row.key === (destination.targetId ?? destination.section),
      )
    : undefined;
  const insertionOffset = targetRow
    ? targetRow.offset +
      (!targetRow.thread || destination?.placement === "after" ? targetRow.height : 0)
    : sourceRow?.offset;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg("Arrange threads")) }}
        actions={{
          items: [{ id: "close", title: m(msg("Done")), systemImage: "xmark" }],
          onSelect: () => navigation.goBack(),
        }}
      />
      <Text
        fontSize={14}
        color={theme.muted}
        layout={{
          paddingLeft: insets.left + 20,
          paddingRight: insets.right + 20,
          paddingTop: insets.top + 12,
          paddingBottom: 10,
        }}
      >
        {m(msg("Drag to reorder, pin, or settle. Changes save when you drop."))}
      </Text>
      <View ref={containerRef} layout={{ flex: 1, overflow: "hidden" }}>
        <ScrollView contentInsetAdjustmentBehavior="never" layout={{ flex: 1 }}>
          <ScrollViewContent
            ref={contentRef}
            layout={{
              height: contentHeight,
              paddingLeft: insets.left,
              paddingRight: insets.right,
              paddingBottom: Math.max(bottomInset, 24),
            }}
          >
            {rows.map((item) => {
              const thread = item.thread;
              const planner =
                item.section === "pinned" || item.section === "active"
                  ? planners[item.section]
                  : null;
              const configLoaded = thread ? configs.has(thread.environmentId) : false;
              const canMoveUp =
                item.section === "pms"
                  ? sections.planPmMove(item.key, "up") !== null
                  : planner?.(item.key, "up") != null;
              const canMoveDown =
                item.section === "pms"
                  ? sections.planPmMove(item.key, "down") !== null
                  : planner?.(item.key, "down") != null;
              const menuItems: MenuEntry[] = [];
              if (thread) {
                if (canMoveUp) {
                  menuItems.push({
                    id: "up",
                    title: m(msg("Move up")),
                    systemImage: "arrow.up",
                  });
                }
                if (canMoveDown) {
                  menuItems.push({
                    id: "down",
                    title: m(msg("Move down")),
                    systemImage: "arrow.down",
                  });
                }
                for (const section of ["pinned", "active", "settled"] as const) {
                  if (item.section === "pms" || section === item.section) continue;
                  const label = threadDragAction(item.section, section, m);
                  if (!label) continue;
                  if (section === "settled" || (section === "active" && activeAutoSorted)) {
                    if (configLoaded) {
                      menuItems.push({
                        id: `section:${section}`,
                        title: label,
                        systemImage: section === "settled" ? "checkmark" : "arrow.uturn.backward",
                      });
                    }
                    continue;
                  }
                  if (
                    ((section === "pinned" || thread.pinnedAt != null) && !configLoaded) ||
                    (section === "active" && item.section === "settled" && !configLoaded) ||
                    (section === "active" && item.section === "snoozed" && !configLoaded)
                  ) {
                    continue;
                  }
                  if (
                    planners[section](item.key, {
                      section,
                      targetId: null,
                      placement: "before",
                    }) !== null
                  ) {
                    menuItems.push({
                      id: `section:${section}`,
                      title: label,
                      systemImage: section === "pinned" ? "pin" : "arrow.uturn.backward",
                    });
                  }
                }
              }

              const gapOffset =
                sourceRow && insertionOffset !== undefined
                  ? threadDragGapOffset(
                      item.offset,
                      sourceRow.offset,
                      sourceRow.height,
                      insertionOffset,
                    )
                  : 0;

              const handleDisabled =
                dropBusy ||
                pendingOrder !== null ||
                (item.section === "pms" &&
                  thread !== undefined &&
                  (sections.pms.length - sections.deskKeys.size < 2 ||
                    !listEnvironments.pinReorderEnvironmentIds.has(thread.environmentId))) ||
                (thread !== undefined &&
                  (holdingEnvironmentIds.has(thread.environmentId) ||
                    (!listEnvironments.pinReorderEnvironmentIds.has(thread.environmentId) &&
                      !listEnvironments.activeReorderEnvironmentIds.has(thread.environmentId))));

              return (
                <ArrangementRow
                  key={item.key}
                  height={item.height}
                  dragging={visiblePreview !== null}
                  lifted={item.key === sourceRow?.key}
                  offset={gapOffset}
                >
                  {thread ? (
                    <>
                      <Text
                        fontSize={16}
                        color={theme.foreground}
                        numberOfLines={2}
                        layout={{ flex: 1, paddingRight: 8 }}
                      >
                        {thread.title}
                      </Text>
                      {!sections.deskKeys.has(item.key) ? (
                        <DragHandle
                          disabled={handleDisabled}
                          containerRef={containerRef}
                          onStart={() => start(item)}
                          onMove={update}
                          onEnd={finish}
                          menuItems={menuItems}
                          onMenuSelect={(id) => {
                            if (id === "up" || id === "down")
                              void moveArrangedThread(thread, id, item.section);
                            else if (id.startsWith("section:")) {
                              const targetSection = id.slice("section:".length) as
                                | "pinned"
                                | "active"
                                | "settled";
                              void moveThread(thread, {
                                section: targetSection,
                                targetId: null,
                                placement: "before",
                              });
                            }
                          }}
                        />
                      ) : null}
                    </>
                  ) : item.more ? (
                    <Pressable
                      onPress={() => {
                        if (olderSettledShelf.loading) return;
                        showMoreOlderSettled(olderSettledShelf, olderSettledFailed, () =>
                          setSettledVisibleCount((count) => count + THREAD_LIST_SETTLED_PAGE_COUNT),
                        );
                      }}
                      layout={{ flex: 1, height: item.height, justifyContent: "center" }}
                    >
                      <Text fontSize={14} color={theme.muted}>
                        {olderSettledShelf.loading
                          ? m(msg({ context: "older threads are loading" })`Loading`)
                          : olderSettledFailed
                            ? m(msg`Could not load older threads. Retry`)
                            : m(
                                msg`${plural(
                                  { count: settledCount - visibleSettled.length },
                                  {
                                    one: part`Show more (${{ count: settledCount - visibleSettled.length }} settled hidden)`,
                                    other: part`Show more (${{ count: settledCount - visibleSettled.length }} settled hidden)`,
                                  },
                                )}`,
                              )}
                      </Text>
                    </Pressable>
                  ) : (
                    <Pressable
                      onPress={() => {
                        const section = item.section;
                        if (section === "snoozed" || section === "settled") {
                          setExpanded((value) => ({ ...value, [section]: !value[section] }));
                        }
                      }}
                      layout={{
                        flex: 1,
                        height: item.height,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <Text fontSize={14} fontWeight="semibold" color={theme.muted}>
                        {m(
                          msg`${{ section: m(SECTION_LABELS[item.section]) }} (${{
                            count:
                              item.section === "settled"
                                ? settledCount
                                : sections[item.section].length,
                          }})`,
                        )}
                      </Text>
                      {item.section === "snoozed" || item.section === "settled" ? (
                        <Icon
                          name={expanded[item.section] ? "chevron.up" : "chevron.down"}
                          size={11}
                          color={theme.iconSubtle}
                        />
                      ) : null}
                    </Pressable>
                  )}
                </ArrangementRow>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
        {visiblePreview ? (
          <View
            ref={previewRef}
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              top: 0,
              left: insets.left + 20,
              right: insets.right + 20,
              height: ROW_HEIGHT,
              justifyContent: "center",
              paddingLeft: 16,
              paddingRight: 16,
              borderWidth: 1,
            }}
            style={{
              background: theme.screen,
              borderColor: theme.border,
              cornerRadius: 12,
              boxShadow: [{ offsetX: 0, offsetY: 4, blurRadius: 16, color: theme.composerShadow }],
            }}
          >
            <Text
              fontSize={16}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={visiblePreview.destination?.section ? 1 : 2}
            >
              {visiblePreview.thread.title}
            </Text>
            {visiblePreview.destination?.section ? (
              <Text fontSize={12} color={theme.muted} numberOfLines={1}>
                {visiblePreview.sourceSection === "pms" ||
                visiblePreview.destination.section === "pms"
                  ? m(msg({ context: "verb, thread action" })`Reorder`)
                  : (threadDragAction(
                      visiblePreview.sourceSection,
                      visiblePreview.destination.section,
                      m,
                    ) ?? "")}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}
