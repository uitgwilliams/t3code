import { discardComposerDraft } from "../../lib/discardComposerDraft";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { SquarePenIcon, XIcon } from "lucide-react";
import {
  memo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { terminalContextDisplayLabels } from "~/lib/terminalContext";
import { cn } from "~/lib/utils";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { useTerminalLabelsByThreadKey } from "~/state/terminalSessions";
import { resolveSidebarRowAccessibility, setFileDragActive } from "../Sidebar.logic";
import { usePendingKeyOwners } from "../chat/pendingKeys";
import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  type ComposerThreadDraftState,
  type DraftSessionState,
} from "../../composerDraftStore";
import { JUMP_HINT_SLOT_CLASS_NAME, JumpHintBadge } from "./SidebarThreadRow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarShowMoreButton } from "./SidebarAggregateRings";

const EMPTY_COMPOSER_PARTS = {
  prompt: "",
  images: [],
  persistedAttachments: [],
  files: [],
  terminalContexts: [],
  previewAnnotations: [],
  reviewComments: [],
} as const;

const EMPTY_ENVIRONMENT_IDS: ReadonlyArray<EnvironmentId> = [];
const EMPTY_WANTED_THREAD_KEYS: ReadonlySet<string> = new Set();

/** Terminal labels for draft threads; an unsent draft stays listed while it has a terminal. */
export function useDraftTerminalLabels(): ReadonlyMap<string, string> {
  const draftRefsKey = useComposerDraftStore((store) => {
    const refs: Array<[EnvironmentId, ThreadId]> = [];
    for (const session of Object.values(store.draftThreadsByThreadKey)) {
      if (session.promotedTo == null) refs.push([session.environmentId, session.threadId]);
    }
    if (refs.length === 0) return "";
    refs.sort((left, right) =>
      left[0] === right[0] ? left[1].localeCompare(right[1]) : left[0].localeCompare(right[0]),
    );
    return JSON.stringify(refs);
  });
  const { environmentIds, wantedThreadKeys } = (() => {
    if (draftRefsKey === "") {
      return {
        environmentIds: EMPTY_ENVIRONMENT_IDS,
        wantedThreadKeys: EMPTY_WANTED_THREAD_KEYS,
      };
    }
    const refs = JSON.parse(draftRefsKey) as Array<[EnvironmentId, ThreadId]>;
    const envIds = new Set<EnvironmentId>();
    const threadKeys = new Set<string>();
    for (const [environmentId, threadId] of refs) {
      envIds.add(environmentId);
      threadKeys.add(`${environmentId}:${threadId}`);
    }
    return {
      environmentIds: [...envIds],
      wantedThreadKeys: threadKeys,
    };
  })();
  return useTerminalLabelsByThreadKey(environmentIds, wantedThreadKeys);
}

export function draftTerminalLabel(
  session: DraftSessionState,
  terminalLabels: ReadonlyMap<string, string>,
): string | null {
  return terminalLabels.get(`${session.environmentId}:${session.threadId}`) ?? null;
}

const SidebarDraftRow = memo(function SidebarDraftRow(props: {
  draftId: DraftId;
  composer: ComposerThreadDraftState | null;
  fallbackLabel: string | null;
  projectDisplayName: string | null;
  isActive: boolean;
  jumpLabel: string | null;
  onNavigate: (draftId: DraftId) => void;
  onDiscard: (draftId: DraftId) => void;
  onContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onFileDrop: (draftId: DraftId, files: File[]) => void;
}) {
  const { draftId, onContextMenu, onDiscard, onFileDrop, onNavigate } = props;
  const composer = props.composer ?? EMPTY_COMPOSER_PARTS;
  const gt = useGT();
  const resolve = useMessages();
  const terminalLabels = terminalContextDisplayLabels(composer.terminalContexts, resolve);
  const promptPreview =
    assistantCitationsToPlainText(
      composerFileLinksToPlainText(
        replaceComposerContextReferences(
          composer.prompt,
          (occurrence) =>
            (occurrence.kind === "terminal"
              ? terminalLabels.get(occurrence.contextId)
              : undefined) ?? occurrence.label,
        ),
      ),
    )
      .trim()
      .split("\n", 1)[0] ?? "";
  // images mirrors persistedAttachments once rehydration finishes; before
  // that only the persisted list is populated, hence max not sum.
  const attachmentCount =
    Math.max(composer.images.length, composer.persistedAttachments.length) +
    composer.files.length +
    composer.terminalContexts.length +
    composer.previewAnnotations.length +
    composer.reviewComments.length;
  const preview =
    promptPreview.length > 0
      ? promptPreview
      : attachmentCount === 0 && props.fallbackLabel !== null
        ? props.fallbackLabel
        : gt`${plural(
            { count: attachmentCount },
            {
              one: part`${{ count: attachmentCount }} attachment`,
              other: part`${{ count: attachmentCount }} attachments`,
            },
          )}`;
  const accessibility = resolveSidebarRowAccessibility({
    title: preview,
    statusLabel: gt`Unsent draft`,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });
  const handleActivate = () => onNavigate(draftId);
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    // Keys targeting the nested discard button belong to the button:
    // preventDefault here would swallow Space's synthesized click and
    // navigate instead of discarding.
    if ((event.target as HTMLElement).closest("button")) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      onContextMenu(draftId, { x: rect.left, y: rect.bottom }, "keyboard");
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onNavigate(draftId);
    }
  };
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    onContextMenu(draftId, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
    addFiles: (files) => onFileDrop(draftId, files),
    addFolders: () => {},
  });
  const handleDiscard = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onDiscard(draftId);
  };
  return (
    <li className="list-none">
      <div
        role="button"
        tabIndex={0}
        data-sidebar-row={`draft:${draftId}`}
        aria-label={accessibility.label}
        aria-current={accessibility.current}
        data-testid="sidebar-draft-row"
        className={cn(
          "group/sidebar-row relative flex h-8 w-full cursor-pointer items-center gap-2 overflow-hidden rounded-md px-2 text-left text-sm max-md:text-base text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : "hover:bg-sidebar-row-hover",
          isFileDragOver && "ring-1 ring-inset ring-primary/70",
        )}
        {...fileDropHandlers}
        onClick={handleActivate}
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
      >
        <SquarePenIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
        <span className="min-w-0 flex-1 truncate text-start" dir={markdownProseDirection(preview)}>
          {preview}
        </span>
        <span
          className={cn(
            "grid min-w-5 max-w-[45%] shrink-0 grid-cols-1 items-center justify-items-end [&>*]:col-start-1 [&>*]:row-start-1",
            props.jumpLabel && JUMP_HINT_SLOT_CLASS_NAME,
          )}
        >
          <span className="max-w-full text-xs text-secondary-label not-pointer-coarse:group-hover/sidebar-row:invisible not-pointer-coarse:group-focus-visible/sidebar-row:invisible not-pointer-coarse:group-has-[:focus-visible]/sidebar-row:invisible pointer-coarse:pe-5">
            <span
              className="block truncate"
              dir={props.projectDisplayName ? textDirection(props.projectDisplayName) : undefined}
            >
              {props.projectDisplayName}
            </span>
          </span>
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                aria-label={gt`Discard draft`}
                onClick={handleDiscard}
                className="pointer-events-none grid size-5 cursor-pointer place-items-center rounded-md text-muted-foreground opacity-0 hover:text-foreground group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100 group-focus-visible/sidebar-row:pointer-events-auto group-focus-visible/sidebar-row:opacity-100 group-has-[:focus-visible]/sidebar-row:pointer-events-auto group-has-[:focus-visible]/sidebar-row:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100"
              >
                <XIcon className="size-3.5" />
              </button>
            }
            label={<T>Discard draft</T>}
          />
          {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
        </span>
      </div>
    </li>
  );
});

function listedDraftComposer(draftId: string | null): ComposerThreadDraftState | null {
  if (draftId === null) return null;
  const store = useComposerDraftStore.getState();
  const session = store.draftThreadsByThreadKey[draftId];
  const composer = store.draftsByThreadKey[draftId];
  return session && session.promotedTo == null && composer && composerDraftHasUserContent(composer)
    ? composer
    : null;
}

/**
 * Unsent drafts listed above the threads, newest first. The open draft keeps the
 * preview it had on arrival, so typing does not change its sidebar row.
 */
export function useSidebarDrafts(
  scopedProjectKeys: ReadonlySet<string> | null,
  routeDraftId: string | null,
  terminalLabels: ReadonlyMap<string, string>,
  excludedEnvironmentIds?: ReadonlySet<string>,
): { draftIds: readonly DraftId[]; routeDraftComposer: ComposerThreadDraftState | null } {
  const [frozenRoute, setFrozenRoute] = useState<{
    routeDraftId: string | null;
    composer: ComposerThreadDraftState | null;
  }>({ routeDraftId: null, composer: null });
  if (frozenRoute.routeDraftId !== routeDraftId) {
    setFrozenRoute({ routeDraftId, composer: listedDraftComposer(routeDraftId) });
  }
  const routeDraftComposer =
    frozenRoute.routeDraftId === routeDraftId ? frozenRoute.composer : null;
  const pendingOwners = usePendingKeyOwners();
  const draftIds = useComposerDraftStore(
    useShallow((store) => {
      const listed: [string, DraftSessionState][] = [];
      for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
        if (session.promotedTo != null || excludedEnvironmentIds?.has(session.environmentId))
          continue;
        if (
          scopedProjectKeys !== null &&
          !scopedProjectKeys.has(`${session.environmentId}:${session.projectId}`)
        ) {
          continue;
        }
        // Composer edits stay frozen while open; terminals and pending keys come and go live.
        const isListed =
          pendingOwners.has(draftKey) ||
          draftTerminalLabel(session, terminalLabels) !== null ||
          (draftKey === routeDraftId
            ? routeDraftComposer !== null
            : composerDraftHasUserContent(store.draftsByThreadKey[draftKey]));
        if (isListed) listed.push([draftKey, session]);
      }
      listed.sort(([, left], [, right]) => right.createdAt.localeCompare(left.createdAt));
      return listed.map(([draftKey]) => DraftId.make(draftKey));
    }),
  );
  return { draftIds, routeDraftComposer };
}

export const SidebarDraftBlock = memo(function SidebarDraftBlock(props: {
  draftIds: readonly DraftId[];
  routeDraftComposer: ComposerThreadDraftState | null;
  terminalLabels: ReadonlyMap<string, string>;
  jumpLabelByDraftId: ReadonlyMap<DraftId, string> | null;
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  routeDraftId: string | null;
  hiddenCount: number;
  expanded: boolean;
  onToggleExpanded: () => void;
  onNavigateToDraft: (draftId: DraftId) => void;
  onDraftContextMenu: (
    draftId: DraftId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onFileDropDraft: (draftId: DraftId, files: File[]) => void;
}) {
  const pendingOwners = usePendingKeyOwners();
  const gt = useGT();
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const draftsByThreadKey = useComposerDraftStore(
    useShallow((store) =>
      Object.fromEntries(
        // The open draft shows its frozen composer, so its keystrokes need no render here.
        props.draftIds.flatMap((draftId) =>
          draftId === props.routeDraftId && props.routeDraftComposer !== null
            ? []
            : [[draftId, store.draftsByThreadKey[draftId]] as const],
        ),
      ),
    ),
  );
  const drafts = props.draftIds.flatMap((draftId) => {
    const session = draftThreadsByThreadKey[draftId];
    const composer =
      (draftId === props.routeDraftId ? props.routeDraftComposer : null) ??
      draftsByThreadKey[draftId] ??
      null;
    return session ? [{ draftId, session, composer }] : [];
  });
  if (drafts.length === 0) {
    return null;
  }
  return (
    <>
      {drafts.map(({ composer, draftId, session }) => {
        const projectKey = `${session.environmentId}:${session.projectId}`;
        return (
          <SidebarDraftRow
            key={draftId}
            draftId={draftId}
            composer={composer}
            fallbackLabel={
              draftTerminalLabel(session, props.terminalLabels) ??
              (pendingOwners.has(draftId) ? gt`API key` : null)
            }
            projectDisplayName={props.projectDisplayNameByKey.get(projectKey) ?? null}
            isActive={draftId === props.routeDraftId}
            jumpLabel={props.jumpLabelByDraftId?.get(draftId) ?? null}
            onNavigate={props.onNavigateToDraft}
            onDiscard={discardComposerDraft}
            onContextMenu={props.onDraftContextMenu}
            onFileDrop={props.onFileDropDraft}
          />
        );
      })}
      {props.hiddenCount > 0 && (
        <li className="list-none">
          <SidebarShowMoreButton
            showMore={!props.expanded}
            hiddenCount={props.hiddenCount}
            data-sidebar-row="drafts:more"
            aria-expanded={props.expanded}
            onClick={props.onToggleExpanded}
            chevronClassName="size-3 shrink-0"
            className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        </li>
      )}
      <li
        aria-hidden
        data-testid="sidebar-draft-divider"
        className="mx-2 my-1.5 h-px list-none bg-sidebar-border"
      />
    </>
  );
});
