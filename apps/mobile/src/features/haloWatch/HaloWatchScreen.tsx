import { useAtomValue } from "@effect/atom-react";
import { haloWatchCopy } from "@t3tools/client-runtime/state/halo-watch";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { haloWatch } from "../../state/haloWatch";
import { SettingsScreen } from "../settings/components/SettingsScreen";

export function HaloWatchScreen() {
  const m = useMessages();
  const environments = useAtomValue(haloWatch.environmentsAtom);
  const enabled = environments.filter(({ view }) => view.enabled);
  return (
    <SettingsScreen title={m(haloWatchCopy.watch)}>
      <ScreenScrollView contentContainerClassName="gap-6 p-5">
        {enabled.length === 0 ? (
          <AppText accessibilityLiveRegion="polite">
            {m(environments[0]?.view.statusMessage ?? haloWatchCopy.unavailable)}
          </AppText>
        ) : (
          enabled.map(({ environmentId, label, view }) => {
            const { checkTime, openUrl, statusMessage, urgentCount, lastKnown } = view;
            return (
              <View key={environmentId} className="gap-2">
                <AppText accessibilityRole="header" className="font-t3-semibold">
                  {label}
                </AppText>
                {statusMessage && <AppText>{m(statusMessage)}</AppText>}
                {urgentCount !== null && (
                  <AppText>
                    {m(
                      lastKnown
                        ? haloWatchCopy.lastKnownCount(urgentCount)
                        : haloWatchCopy.urgentCount(urgentCount),
                    )}
                  </AppText>
                )}
                {checkTime && (
                  <AppText className="text-foreground-muted">
                    {m(haloWatchCopy.lastCheck(checkTime))}
                  </AppText>
                )}
                {openUrl && (
                  <Button
                    label={m(haloWatchCopy.open)}
                    onPress={() => void tryOpenWebLink(openUrl)}
                  />
                )}
              </View>
            );
          })
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
