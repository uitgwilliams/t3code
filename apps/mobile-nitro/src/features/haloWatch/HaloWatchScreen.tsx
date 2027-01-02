import { useAtomValue } from "@effect/atom-react";
import { haloWatchCopy } from "@t3tools/client-runtime/state/halo-watch";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl as openSystemUrl } from "../../platform/native.ts";
import { haloWatch } from "../../state/haloWatch.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Note, SettingsPage } from "../settings/controls.tsx";

export function HaloWatchScreen() {
  const m = useMessages();
  const environments = useAtomValue(haloWatch.environmentsAtom);
  const enabled = environments.filter(({ view }) => view.enabled);
  return (
    <SettingsPage>
      {enabled.length === 0 ? (
        <Note>{m(environments[0]?.view.statusMessage ?? haloWatchCopy.unavailable)}</Note>
      ) : (
        enabled.map(({ environmentId, label, view }) => {
          const { checkTime, openUrl, statusMessage, urgentCount, lastKnown } = view;
          return (
            <GroupedSection key={environmentId} title={label}>
              {statusMessage && <Note>{m(statusMessage)}</Note>}
              {urgentCount !== null && (
                <Note>
                  {m(
                    lastKnown
                      ? haloWatchCopy.lastKnownCount(urgentCount)
                      : haloWatchCopy.urgentCount(urgentCount),
                  )}
                </Note>
              )}
              {checkTime && <Note>{m(haloWatchCopy.lastCheck(checkTime))}</Note>}
              {openUrl && (
                <GroupedRow title={m(haloWatchCopy.open)} onPress={() => openSystemUrl(openUrl)} />
              )}
            </GroupedSection>
          );
        })
      )}
    </SettingsPage>
  );
}
