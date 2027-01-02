import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChartNoAxesColumnIcon,
  SettingsIcon,
  GiftIcon,
  BellIcon,
  ActivityIcon,
  ClipboardListIcon,
} from "lucide-react";
import { type ReactNode, memo } from "react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { haloWatchCopy } from "@t3tools/client-runtime/state/halo-watch";
import { haloWatch } from "../../state/haloWatch";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { isHomeDraftOpen } from "../../homeDraft";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  navigateHistory,
  useCanNavigateHistory,
  type HistoryDirection,
} from "../../navigationHistory";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useWrappedUnopened } from "../../state/wrappedNotice";
import { cn } from "../../lib/utils";
import { T3Wordmark } from "../T3Wordmark";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useEnvironments } from "../../state/environments";
import { useMonitorsAccess } from "../monitors/monitors.logic";
import { MonitorAlertCountBadge, useMonitorAlerts } from "../monitors/MonitorAlertsPopover";
import { revealMonitorsPopout } from "../../monitorsPopoutStore";
import { useMonitorsUiStore } from "../../monitorsUiStore";
import { offersOperations } from "../operations/overview.logic";
import { SidebarUsageCounters } from "./SidebarUsageCounters";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const gt = useGT();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  const header = (
    <div
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant={backdropVariant ? "media-navigation" : "ghost"}
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
        <div className="flex shrink-0 items-center gap-1">
          <SidebarBrand onBackdrop={backdropVariant !== null} />
          {isElectron ? (
            <div className="hidden items-center md:flex">
              <HistoryNavigationButton direction="back" onBackdrop={backdropVariant !== null} />
              <HistoryNavigationButton direction="forward" onBackdrop={backdropVariant !== null} />
            </div>
          ) : null}
        </div>
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
    </div>
  );
  return (
    <>
      {header}
      <SidebarMonitorsLink />
      <SidebarHaloWatchLink />
    </>
  );
});

function SidebarHaloWatchLink() {
  const m = useMessages();
  const { setOpenMobile } = useSidebarMobile();
  const selected = useLocation({ select: ({ pathname }) => /^\/halo-watch\/?$/.test(pathname) });
  const watch = useAtomValue(haloWatch.navigationAtom);
  if (!watch) return null;
  const count = watch.view.badge;
  return (
    <SidebarMenu className="mx-2 w-auto!">
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={selected}
          render={<Link to="/halo-watch" search={{ env: watch.environmentId }} />}
          onClick={() => setOpenMobile(false)}
        >
          <BellIcon />
          <span>{m(haloWatchCopy.watch)}</span>
          {count !== null && (
            <span className="ms-auto shrink-0">
              <Badge size="sm" variant="secondary" aria-label={m(haloWatchCopy.urgentCount(count))}>
                {count}
              </Badge>
            </span>
          )}
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function SidebarMonitorsLink() {
  const gt = useGT();
  const { environmentId } = useMonitorsAccess();
  const { count, badgeTone } = useMonitorAlerts();
  const { setOpenMobile } = useSidebarMobile();
  const selected = useLocation({ select: ({ pathname }) => /^\/monitors\/?$/.test(pathname) });
  if (!environmentId) return null;
  return (
    <SidebarMenu className="mx-2 w-auto!">
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={selected}
          render={
            <Link
              to="/monitors"
              search={() => ({ tab: useMonitorsUiStore.getState().tab })}
              state={{ monitorsReturn: true }}
            />
          }
          onClick={(event) => {
            if (revealMonitorsPopout() || selected) event.preventDefault();
            setOpenMobile(false);
          }}
        >
          <ActivityIcon />
          <span>
            <T>Monitors</T>
          </span>
          {count > 0 ? (
            <>
              <span className="ms-auto flex shrink-0">
                <MonitorAlertCountBadge count={count} tone={badgeTone} />
              </span>
              <span className="sr-only">
                {gt`${plural(
                  { count },
                  {
                    one: part`, ${{ count }} alert`,
                    other: part`, ${{ count }} alerts`,
                  },
                )}`}
              </span>
            </>
          ) : null}
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

export function SidebarBrandWidthProbe({
  isElectron,
  onWidthChange,
}: {
  isElectron: boolean;
  onWidthChange: (width: number) => void;
}) {
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex gap-1">
        <SidebarBrandMark onBackdrop={false} />
        {isElectron ? <div className="w-[calc(2*var(--workspace-titlebar-control-size))]" /> : null}
      </div>
    </div>
  );
}

function HistoryNavigationButton({
  direction,
  onBackdrop,
}: {
  direction: HistoryDirection;
  onBackdrop: boolean;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const enabled = useCanNavigateHistory(direction);
  const gt = useGT();
  const label = direction === "back" ? gt`Go back` : gt`Go forward`;
  const shortcutLabel = shortcutLabelForCommand(
    keybindings,
    direction === "back" ? "navigation.back" : "navigation.forward",
  );
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          className={cn(
            "[-webkit-app-region:no-drag]",
            onBackdrop && "relative top-auto translate-y-0",
          )}
          disabled={!enabled}
          onClick={() => navigateHistory(direction)}
          size="icon-sm"
          variant={onBackdrop ? "media-navigation" : "ghost"}
        />
      }
      label={
        <>
          {label}
          {shortcutLabel ? ` (${shortcutLabel})` : ""}
        </>
      }
      side="bottom"
    >
      <Icon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function SidebarBrand({ onBackdrop }: { onBackdrop: boolean }) {
  const gt = useGT();
  const router = useRouter();
  return (
    <Link
      aria-label={gt`G3 Code home`}
      className={cn(
        "relative z-10 ml-[var(--workspace-titlebar-content-left)] hidden h-7 w-fit min-w-0 shrink-0 items-center overflow-hidden rounded-md outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset md:flex",
        onBackdrop ? "text-white" : "text-foreground",
      )}
      onClick={(event) => {
        // Modified clicks open another tab or window.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        // Home would replace itself with this same draft, leaving a duplicate Back stop.
        if (isHomeDraftOpen(router)) event.preventDefault();
      }}
      to="/"
    >
      <SidebarBrandMark onBackdrop={onBackdrop} />
    </Link>
  );
}

function SidebarBrandMark({ onBackdrop }: { onBackdrop: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-baseline gap-1 text-sm font-medium tracking-tight">
      <T3Wordmark aria-label="G3" className="h-[1cap] w-auto shrink-0" />
      <span
        className={cn(
          "truncate [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1",
          onBackdrop ? "text-white/70" : "text-muted-foreground",
        )}
      >
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
        {"Code"}
      </span>
    </span>
  );
}

function SidebarUtilityItem({
  icon,
  label,
  onClick,
  className,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  className?: string;
}) {
  return (
    // Shrinks only when the footer row runs out of room.
    <SidebarMenuItem className={cn("min-w-0 *:max-w-full", className)}>
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton aria-label={label} onClick={onClick} size="icon">
            {icon}
          </SidebarMenuButton>
        }
        label={label}
      />
    </SidebarMenuItem>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const hasOperations = useEnvironments().environments.some(offersOperations);
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const isWrappedUnopened = useWrappedUnopened();
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const handleUsageClick = (refreshLimits: boolean) => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage", search: refreshLimits ? { refreshLimits: true } : {} });
  };

  const handleWrappedClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/wrapped" });
  };

  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  const actions = (
    <SidebarMenu className="flex-row items-center justify-end @max-[14.5rem]:has-[[data-host-pressure]]:[&_[data-size=icon]]:max-w-6">
      {!isOnUtilityPage && hasOperations && (
        <SidebarUtilityItem
          className="[inset-inline-start:var(--sidebar-update-unused-width,0px)]"
          icon={<ClipboardListIcon />}
          label={gt`Operations`}
          onClick={() => {
            closeMobileSidebar();
            void navigate({ to: "/operations" });
          }}
        />
      )}
      {isOnUtilityPage ? null : (
        <SidebarUtilityItem
          // In a narrow sidebar, gives its room to an undo, update or memory item before Settings.
          className="[inset-inline-start:var(--sidebar-update-unused-width,0px)] @max-[17rem]:not-nth-last-2:hidden"
          icon={
            <>
              <GiftIcon />
              {isWrappedUnopened ? (
                <span
                  aria-hidden
                  className="absolute right-1 top-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
                />
              ) : null}
            </>
          }
          label={gt`Wrapped 2026`}
          onClick={handleWrappedClick}
        />
      )}
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill />
      <SidebarHostPressureWarning />
      {isOnUtilityPage ? null : (
        <SidebarUtilityItem
          icon={
            <>
              <SettingsIcon />
              {hasMcpFailures ? (
                <span
                  aria-hidden
                  className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
                />
              ) : null}
            </>
          }
          label={gt`Settings`}
          onClick={handleSettingsClick}
        />
      )}
    </SidebarMenu>
  );

  return (
    <SidebarMenu className="flex-row flex-wrap items-center">
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>
              <T>Back</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        <SidebarUsageCounters
          onClick={() => handleUsageClick(true)}
          fallback={
            <SidebarUtilityItem
              className="me-auto"
              icon={<ChartNoAxesColumnIcon />}
              label={gt`Usage`}
              onClick={() => handleUsageClick(false)}
            />
          }
        />
      )}
      <SidebarMenuItem className="min-w-min flex-1 has-[>ul:empty]:hidden">
        {actions}
      </SidebarMenuItem>
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  isElectron,
}: {
  isElectron: boolean;
}) {
  return (
    <SidebarFooter className="@container">
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
      </div>
      <div className={cn(isElectron && "drag-region")}>
        <SidebarUtilityMenu />
      </div>
    </SidebarFooter>
  );
});
