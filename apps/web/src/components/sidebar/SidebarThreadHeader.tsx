import { useGT, T, useMessages } from "gt-react";
import { SearchIcon, SquarePenIcon, XIcon, ArrowUpDownIcon, LockKeyholeIcon } from "lucide-react";
import type {
  ComponentProps,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
  RefObject,
} from "react";
import { useStore } from "zustand";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "~/textDirection";
import {
  activeSearchResultIndex,
  searchResultElementId,
  type SearchHighlight,
} from "./SidebarSearchResults";
import { SidebarPmSortOrder } from "@t3tools/contracts/settings";
import { PM_SORT_LABELS, type PmSortPreferences } from "@t3tools/client-runtime/state/pm-sort";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuTrigger,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
} from "../ui/menu";

export interface SidebarThreadHeaderProps {
  hasProjects: boolean;
  projectScope: ReactNode;
  pmSort: PmSortPreferences | undefined;
  onPmSortChange: (patch: Partial<PmSortPreferences>) => void;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
  newThreadInProjectShortcutLabel: string | null | undefined;
  showNewThreadInProjectHint: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchFocus: () => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultKeys: ReadonlyArray<string>;
  searchHighlight: SearchHighlight;
  onClearSearch: () => void;
}

export function SidebarThreadHeader({
  hasProjects,
  projectScope,
  pmSort,
  onPmSortChange,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
  newThreadInProjectShortcutLabel,
  showNewThreadInProjectHint,
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchFocus,
  onSearchKeyDown,
  isSearching,
  searchResultKeys,
  searchHighlight,
  onClearSearch,
}: SidebarThreadHeaderProps) {
  const gt = useGT();
  const newThreadLabel = newThreadShortcutLabel
    ? gt`New thread (${{ shortcut: newThreadShortcutLabel }})`
    : gt`New thread`;

  return (
    <div className="isolate flex items-center gap-1">
      <div className="group/search flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
        <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
        <SidebarSearchInput
          inputRef={searchInputRef}
          query={searchQuery}
          onQueryChange={onSearchQueryChange}
          onFocus={onSearchFocus}
          onKeyDown={onSearchKeyDown}
          isSearching={isSearching}
          resultKeys={searchResultKeys}
          highlight={searchHighlight}
        />
        <Button
          type="button"
          size="icon-micro"
          variant="ghost-muted"
          className={cn("shrink-0", !searchQuery && "invisible group-focus-within/search:visible")}
          aria-label={gt`Clear thread search`}
          onPointerDown={(event) => {
            // Safari can blur the input without focusing the button, hiding it before click.
            const button = event.currentTarget;
            if (button.parentElement?.contains(button.ownerDocument.activeElement)) {
              event.preventDefault();
            }
          }}
          onClick={(event) => {
            onClearSearch();
            searchInputRef.current?.blur();
            event.currentTarget.blur();
          }}
        >
          <XIcon className="size-3" />
        </Button>
      </div>
      <div className="flex shrink-0 items-center">
        {hasProjects ? projectScope : null}
        {pmSort ? <SidebarPmSortMenu preferences={pmSort} onChange={onPmSortChange} /> : null}
        <SidebarHeaderIconButton
          label={gt`New thread`}
          tooltip={
            showNewThreadInProjectHint ? (
              <span className="flex flex-col gap-0.5">
                <span>{newThreadLabel}</span>
                <span className="text-muted-foreground">
                  {newThreadInProjectShortcutLabel
                    ? gt`New thread in current project: Shift+click (${{ shortcut: newThreadInProjectShortcutLabel }})`
                    : gt`New thread in current project: Shift+click`}
                </span>
              </span>
            ) : (
              newThreadLabel
            )
          }
          disabled={newThreadDisabled}
          onClick={onNewThread}
        >
          <SquarePenIcon />
        </SidebarHeaderIconButton>
      </div>
    </div>
  );
}

function SidebarPmSortMenu({
  preferences,
  onChange,
}: {
  preferences: PmSortPreferences;
  onChange: (patch: Partial<PmSortPreferences>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { sidebarPmSortOrder, sidebarPmKeepInactiveAtBottom } = preferences;
  const modeLabel = m(PM_SORT_LABELS[sidebarPmSortOrder]);
  const label = gt`Sort PMs · ${{ mode: modeLabel }}`;
  return (
    <Menu>
      <MenuTrigger render={<SidebarHeaderIconButton label={label} />}>
        <ArrowUpDownIcon />
        {sidebarPmSortOrder !== "newest" ? (
          <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />
        ) : null}
      </MenuTrigger>
      <MenuPopup align="end" width="content">
        <MenuGroup>
          <MenuGroupLabel>
            <T>Sort PMs</T>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={sidebarPmSortOrder}
            onValueChange={(value) => {
              const mode = SidebarPmSortOrder.literals.find((mode) => mode === value);
              if (mode !== undefined) onChange({ sidebarPmSortOrder: mode });
            }}
          >
            {SidebarPmSortOrder.literals.map((mode) => (
              <MenuRadioItem key={mode} value={mode} closeOnClick>
                <span className="flex items-center gap-2">
                  <span className="w-4">
                    <MenuRadioItemIndicator />
                  </span>
                  {m(PM_SORT_LABELS[mode])}
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        <MenuCheckboxItem
          variant="switch"
          checked={sidebarPmKeepInactiveAtBottom}
          onCheckedChange={(checked) => onChange({ sidebarPmKeepInactiveAtBottom: checked })}
        >
          <T>Keep inactive at bottom</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        <p className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-muted-foreground">
          <LockKeyholeIcon aria-hidden className="size-3 shrink-0" />
          <T>Desk stays first · drag switches to Manual</T>
        </p>
      </MenuPopup>
    </Menu>
  );
}

/** The part of the header that follows the highlighted result. */
function SidebarSearchInput({
  inputRef,
  ...props
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  onQueryChange: (value: string) => void;
  onFocus: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  resultKeys: ReadonlyArray<string>;
  highlight: SearchHighlight;
}) {
  const gt = useGT();
  const activeIndex = useStore(props.highlight, ({ key }) =>
    activeSearchResultIndex(props.resultKeys, key, !props.isSearching),
  );
  const resultsVisible = props.resultKeys.length > 0;
  return (
    <SidebarInput
      ref={inputRef}
      nativeInput
      type="search"
      dir={textDirection(props.query) ?? "auto"}
      value={props.query}
      onChange={(event) => props.onQueryChange(event.currentTarget.value)}
      onFocus={props.onFocus}
      onKeyDown={props.onKeyDown}
      placeholder={gt({ context: "search field placeholder" })`Search`}
      aria-label={gt`Search threads`}
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={resultsVisible}
      aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
      aria-activedescendant={
        resultsVisible && activeIndex >= 0 ? searchResultElementId(activeIndex) : undefined
      }
      className="min-w-0 flex-1"
    />
  );
}

export function SidebarHeaderIconButton({
  label,
  tooltip = label,
  className,
  children,
  ...rest
}: {
  label: string;
  tooltip?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "isActive" | "aria-label"
>) {
  return (
    <SharedTooltipTrigger
      render={
        <SidebarMenuButton
          size="icon"
          type="button"
          aria-label={label}
          {...rest}
          className={cn("relative size-7 shrink-0 not-pointer-fine:overflow-visible", className)}
        />
      }
      label={tooltip}
    >
      {children}
      <span
        aria-hidden
        className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}
