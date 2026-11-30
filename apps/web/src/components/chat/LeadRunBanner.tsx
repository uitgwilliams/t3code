import { Link } from "@tanstack/react-router";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { CrownIcon } from "lucide-react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { CollapsedComposerStopAction } from "./ComposerPrimaryActions";

export function LeadRunBanner(props: {
  lead: ScopedThreadRef;
  title: string;
  onMessageLead: () => void;
  onUnlock: () => void;
  onInterrupt: () => void;
  canInterrupt: boolean;
  canOperateThread: boolean;
  runId: string | null;
}) {
  return (
    <ComposerBanner.Root detached density="comfortable">
      <ComposerBanner.Row>
        <ComposerBanner.Icon>
          <CrownIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>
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
        </ComposerBanner.Content>
      </ComposerBanner.Row>
      <div className="flex flex-wrap items-center justify-end gap-2 px-2 pb-1">
        <Button size="sm" variant="outline" onClick={props.onUnlock}>
          <T>Send here anyway</T>
        </Button>
        <CollapsedComposerStopAction
          canInterrupt={props.canInterrupt}
          canOperateThread={props.canOperateThread}
          runId={props.runId}
          hasSendableContent={false}
          isEditingQueuedMessage={false}
          onInterrupt={props.onInterrupt}
        >
          {null}
        </CollapsedComposerStopAction>
        <Button size="sm" onClick={props.onMessageLead}>
          <T>Message lead</T>
        </Button>
      </div>
    </ComposerBanner.Root>
  );
}

export function LeadDirectNotice({ onLock }: { onLock: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-1 text-xs text-muted-foreground">
      <T>
        Direct to this thread: messages you send now go with !direct. Queued and dictated messages
        still go to the lead.
      </T>
      <Button size="xs" variant="ghost" onClick={onLock}>
        <T>Back to lead</T>
      </Button>
    </div>
  );
}
