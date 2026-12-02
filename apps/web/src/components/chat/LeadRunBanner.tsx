import { Link } from "@tanstack/react-router";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { LeadIcon } from "../sidebar/SidebarLeadGroup";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { CollapsedComposerStopAction } from "./ComposerPrimaryActions";

export function LeadRunBanner(props: {
  lead: ScopedThreadRef | null;
  title: string | null;
  onMessageLead?: (() => void) | undefined;
  onUnlock: () => void;
  onInterrupt: () => void;
  canInterrupt: boolean;
  canOperateThread: boolean;
  runId: string | null;
}) {
  return (
    <ComposerBanner.Root detached density="comfortable">
      <ComposerBanner.Row layout="wrap-actions" className="gap-y-2 px-2 py-1">
        <ComposerBanner.Icon className="size-8 rounded-md bg-primary/10 text-primary [&>svg]:size-4">
          <LeadIcon aria-hidden />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="flex-col items-start gap-0">
          <span className="font-medium">
            {props.lead !== null && props.title !== null ? (
              <T>
                Run by{" "}
                <Link
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams(props.lead)}
                  className="font-medium underline"
                >
                  <Var>{props.title}</Var>
                </Link>
              </T>
            ) : props.title !== null ? (
              <T>
                Run by <Var>{props.title}</Var>
              </T>
            ) : (
              <T>Run by project lead</T>
            )}
          </span>
          <span className="text-muted-foreground">
            {props.lead !== null ? (
              <T>Messages here go to the lead.</T>
            ) : (
              <T>Lead thread is unavailable.</T>
            )}
          </span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button size="sm" variant="outline" onClick={props.onUnlock}>
            <T>Send here anyway</T>
          </Button>
          <CollapsedComposerStopAction
            labeled
            canInterrupt={props.canInterrupt}
            canOperateThread={props.canOperateThread}
            runId={props.runId}
            hasSendableContent={false}
            isEditingQueuedMessage={false}
            onInterrupt={props.onInterrupt}
          >
            {null}
          </CollapsedComposerStopAction>
          {props.onMessageLead ? (
            <Button size="sm" onClick={props.onMessageLead}>
              <T>Message lead</T>
            </Button>
          ) : null}
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

export function LeadDirectNotice({ onLock }: { onLock: () => void }) {
  return (
    <ComposerBanner.Root detached variant="warning">
      <ComposerBanner.Row layout="wrap-actions">
        <ComposerBanner.Icon className="text-warning-foreground">
          <TriangleAlertIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="text-warning-foreground">
          <T>Direct to this thread: typed and dictated messages go here with !direct.</T>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button size="xs" variant="ghost" onClick={onLock}>
            <T>Back to lead</T>
          </Button>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}
