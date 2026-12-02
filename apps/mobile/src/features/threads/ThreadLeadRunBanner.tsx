import { T, useGT, Var } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";

export function ThreadLeadRunBanner(props: {
  readonly title: string | null;
  readonly onOpenLead?: (() => void) | undefined;
  readonly onUnlock: () => void;
  readonly onMessageLead?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <View className="rounded-2xl border border-border bg-card px-3.5 py-2.5">
      <View className="flex-row items-center gap-2.5">
        <View className="h-7 w-7 items-center justify-center rounded-lg bg-primary/10">
          <SymbolView
            name="point.3.connected.trianglepath.dotted"
            size={14}
            tintColorClassName="accent-primary"
          />
        </View>
        <View className="min-w-0 flex-1">
          <AppText numberOfLines={1} textRole="footnote" className="text-foreground">
            {props.onOpenLead !== undefined && props.title !== null ? (
              <T>
                Run by{" "}
                <AppText
                  textRole="footnote"
                  accessibilityRole="link"
                  className="font-t3-bold text-foreground underline"
                  onPress={props.onOpenLead}
                >
                  <Var>{props.title}</Var>
                </AppText>
              </T>
            ) : props.title !== null ? (
              <T>
                Run by <Var>{props.title}</Var>
              </T>
            ) : (
              <T>Run by project lead</T>
            )}
          </AppText>
          <AppText numberOfLines={1} textRole="caption" className="text-foreground-muted">
            {props.onOpenLead !== undefined ? (
              <T>Messages here go to the lead.</T>
            ) : (
              <T>Lead thread is unavailable.</T>
            )}
          </AppText>
        </View>
      </View>
      <View className="mt-2.5 flex-row gap-2">
        <View className="min-w-0 flex-1">
          <Button
            size="compact"
            tone="secondary"
            fullWidth
            label={gt("Send here")}
            onPress={props.onUnlock}
          />
        </View>
        {props.onMessageLead !== undefined ? (
          <View className="min-w-0 flex-1">
            <Button
              size="compact"
              tone="primary"
              fullWidth
              label={gt("Message lead")}
              onPress={props.onMessageLead}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function ThreadLeadDirectNotice(props: { readonly onLock: () => void }) {
  const gt = useGT();
  return (
    <View className="flex-row items-center gap-2.5 rounded-2xl border border-warning-border bg-warning px-3.5 py-2.5">
      <SymbolView
        name="exclamationmark.triangle"
        size={16}
        tintColorClassName="accent-warning-foreground"
      />
      <AppText textRole="caption" className="min-w-0 flex-1 text-warning-foreground">
        <T>Direct to this thread: typed and dictated messages go here with !direct.</T>
      </AppText>
      <Button size="compact" tone="text" label={gt("Back to lead")} onPress={props.onLock} />
    </View>
  );
}
