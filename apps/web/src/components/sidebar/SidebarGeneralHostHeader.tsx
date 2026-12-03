import { PlusIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { type GeneralHostSection } from "./generalFolder.logic";
import { compactSidebarTimeLabel } from "./SidebarThreadRow";

export {
  consolidateGeneralFolderGroups,
  type GeneralHostSection,
  generalHostShowAllKey,
  isGeneralFolderGroup,
  planGeneralHostSections,
  resolveGeneralPinTargetMembers,
} from "./generalFolder.logic";

export const SidebarGeneralHostHeader = memo(function SidebarGeneralHostHeader(props: {
  host: GeneralHostSection;
  onNewThread: (project: SidebarProjectGroupMember) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const { host } = props;

  const offlineStatusLabel = (() => {
    if (host.online) return null;
    if (host.lastSeenAt === null) {
      return gt("Offline");
    }
    const age = compactSidebarTimeLabel(host.lastSeenAt, Date.parse(`${nowMinute}:00.000Z`), m);
    if (!age) {
      return gt("Offline");
    }
    if (age === m(msg("now", { $context: "relative time" }))) {
      return gt("Offline · seen just now");
    }
    return gt("Offline · seen {age} ago", { age });
  })();

  return (
    <li
      data-testid="sidebar-general-host-header"
      data-environment-id={host.environmentId}
      data-offline={host.online ? undefined : "true"}
      className="ms-5.5 list-none border-s border-sidebar-border ps-1 pt-1 first:pt-0"
    >
      <div className="flex h-7 items-center gap-1.5 px-2 text-xs">
        <EnvironmentMachineIcon
          kind={host.machineKind}
          aria-hidden
          className="size-3.5 shrink-0 text-sidebar-muted-foreground"
        />
        <span
          className={cn(
            "shrink-0 font-semibold",
            host.online ? "text-sidebar-foreground" : "text-sidebar-muted-foreground",
          )}
        >
          {host.label}
        </span>
        {host.online ? (
          <span className="inline-flex min-w-0 flex-1 items-center gap-1 truncate text-2xs font-normal text-sidebar-muted-foreground">
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
            {gt("Online")}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-2xs font-normal text-warning-foreground">
            {offlineStatusLabel}
          </span>
        )}
        {host.project.archivedAt == null ? (
          <span className="ms-auto shrink-0">
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="secondary"
                  disabled={!host.online}
                  aria-label={gt("New chat on {host}", { host: host.label })}
                  onClick={() => props.onNewThread(host.project)}
                />
              }
              label={host.online ? gt("New chat") : gt("{host} is offline", { host: host.label })}
            >
              <PlusIcon aria-hidden />
            </SharedTooltipTrigger>
          </span>
        ) : null}
      </div>
    </li>
  );
});
