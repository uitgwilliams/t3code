import { useGT } from "gt-react";
import { localSidebarRowLayoutSetAt } from "../../hooks/useDefaultTheme";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import {
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  storedSidebarRowLayout,
  WEB_DEFAULT_CARD_STORED_LAYOUT,
} from "../sidebar/sidebarRowLayout";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function SidebarRowLayoutRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const stored = useClientSettings((settings) => settings.sidebarRowLayout);
  const layout = resolveSidebarRowLayout(stored, WEB_DEFAULT_CARD_STORED_LAYOUT);
  const visible = !layout.hidden.some((token) => token.id === "environment");
  return (
    <SettingsRow
      {...searchableSetting("sidebar-row-layout")}
      description={gt`Show the environment icon in sidebar thread rows.`}
      control={
        <Switch
          checked={visible}
          aria-label={gt`Show environment icon`}
          onCheckedChange={(checked) => {
            const token = [
              ...layout.top,
              ...layout.middle,
              ...layout.bottom,
              ...layout.hidden,
            ].find((item) => item.id === "environment");
            if (!token) return;
            const line = checked ? "middle" : "hidden";
            updateClientSettings({
              sidebarRowLayout: storedSidebarRowLayout(
                moveSidebarRowToken(layout, token.key, line, layout[line].length),
                WEB_DEFAULT_CARD_STORED_LAYOUT,
              ),
              sidebarRowLayoutSetAt: localSidebarRowLayoutSetAt(),
            });
          }}
        />
      }
    />
  );
}
