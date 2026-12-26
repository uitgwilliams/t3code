import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { deskPmQuestionsAtom, deskPmThreadAtom } from "../../state/deskPmQuestions.ts";
import { unconfirmedEnvironmentAtom } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { DeskPmTap } from "./DeskPmTap.tsx";
import { currentDeskPmQuestions, deskPmRow } from "./deskPmQuestions.logic.ts";

/** One line above Desk's message box that opens the PMs' questions; nothing on any other thread. */
export function DeskPmQuestionsRow(props: { readonly threadRef: ScopedThreadRef }) {
  const deskThread = useAtomValue(deskPmThreadAtom(props.threadRef.environmentId));
  return deskThread === props.threadRef.threadId ? <Row {...props} /> : null;
}

function Row(props: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId } = props.threadRef;
  // A covered Desk lets the PM threads go.
  const focused = useIsFocused();
  const read = useAtomValue(deskPmQuestionsAtom(focused ? props.threadRef : null));
  const unconfirmed = useAtomValue(unconfirmedEnvironmentAtom(environmentId));
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const size = useTextRoles();
  const theme = useTheme();
  const m = useMessages();
  const row = deskPmRow(currentDeskPmQuestions(read, unconfirmed), m);
  if (row === undefined) return null;
  const line = { fontSize: size("footnote"), lineHeight: Math.round(size("footnote") * 1.4) };
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 44,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderWidth: 1,
      }}
      style={{ background: theme.cardAlt, cornerRadius: 14, borderColor: theme.border }}
    >
      <Text
        {...line}
        fontWeight="bold"
        color={theme.foreground}
        numberOfLines={1}
        layout={{ flexShrink: 1 }}
      >
        {row.title}
      </Text>
      <Text {...line} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
        {`· ${row.names}`}
      </Text>
      <Icon name="chevron.right" size={14} color={theme.icon} />
      <DeskPmTap
        label={`${row.title}. ${row.names}. ${m(msg("Open PM questions"))}`}
        onPress={() => navigation.push("DeskPmQuestions", { environmentId })}
      />
    </View>
  );
}
