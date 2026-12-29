import { useAtomValue } from "@effect/atom-react";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { childThreadApprovalsAtom } from "../../state/threads.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { useScreenSize } from "./embedWidth.ts";
import { PendingApprovalCard } from "./RequestCards.tsx";

const MAX_LIST_HEIGHT = 280;

function ChildApproval(props: { readonly entry: ChildThreadApproval }) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  const canOperate = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  return (
    <View layout={{ gap: 6 }}>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground} layout={{ paddingLeft: 4 }}>
        {m(msg`Approval from ${{ title: entry.title }}`)}
      </Text>
      <PendingApprovalCard
        threadRef={entry.thread}
        approval={entry.approval}
        canOperate={canOperate}
      />
    </View>
  );
}

// Reads insets here so nav-bar minimize animations re-render only this wrapper, not the cards.
function ChildApprovalsScroll(props: { readonly children: React.ReactNode }) {
  const { height } = useScreenSize();
  const insets = useSafeArea("top");
  const bottomInset = useBottomInset();
  const visibleHeight = height - insets.top - bottomInset;
  // Cap at a third of visible height because a taller footer no longer lifts above the Android keyboard.
  const maxHeight =
    visibleHeight > 0 ? Math.min(MAX_LIST_HEIGHT, visibleHeight / 3) : MAX_LIST_HEIGHT;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ flex: undefined, flexShrink: 1, maxHeight }}
    >
      <ScrollViewContent layout={{ gap: 10 }}>{props.children}</ScrollViewContent>
    </ScrollView>
  );
}

/**
 * apps/mobile's ChildThreadApprovals: bubbles pending approval requests from child/subagent
 * threads into the parent thread above its composer.
 */
export function ChildThreadApprovals(props: { readonly threadRef: ScopedThreadRef }) {
  const approvals = useAtomValue(childThreadApprovalsAtom(props.threadRef));
  if (approvals.length === 0) return null;
  if (approvals.length === 1) {
    const only = approvals[0]!;
    return <ChildApproval entry={only} />;
  }
  return (
    <ChildApprovalsScroll>
      {approvals.map((entry) => (
        <ChildApproval
          key={`${entry.thread.environmentId}:${entry.thread.threadId}:${entry.approval.requestId}`}
          entry={entry}
        />
      ))}
    </ChildApprovalsScroll>
  );
}
