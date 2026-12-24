import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useMemo, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { deskPmQuestionsAtom, deskPmThreadAtom } from "../../state/deskPmQuestions.ts";
import { unconfirmedEnvironmentAtom } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { type TextRole, useTextRoles } from "../../ui/typography.ts";
import { DeskPmTap } from "./DeskPmTap.tsx";
import {
  currentDeskPmQuestions,
  type DeskPmGo,
  type DeskPmHeldScreen,
  type DeskPmNoticeKind,
  deskPmOpenParams,
  deskPmScreenModel,
  holdDeskPmScreen,
} from "./deskPmQuestions.logic.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { Card } from "./RequestCards.tsx";

const LINK_LABELS = {
  secret: msg("Secret entry waiting"),
  approval: msg("Approval waiting"),
  question: msg("Question waiting"),
  other: msg("Waiting on you"),
  loading: msg("Loading questions"),
  disconnected: msg("Disconnected"),
  failed: msg("Questions could not be loaded"),
} satisfies Record<DeskPmNoticeKind, string>;

/** The longest the page shown before stands in for PMs that are being read again. */
const REREAD_MS = 2000;

/** The PMs' open questions for one environment's Desk. Read only. */
export function DeskPmQuestionsScreen() {
  const { environmentId } = useRoute().params as DetailRoutes["DeskPmQuestions"];
  const theme = useTheme();
  const m = useMessages();
  const deskThread = useAtomValue(deskPmThreadAtom(environmentId));
  // The Desk it was opened for: nothing is shown once another thread is Desk.
  const [opened, setOpened] = useState(deskThread);
  if (opened === undefined && deskThread !== undefined) setOpened(deskThread);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("PM questions")) }} />
      {opened !== undefined && deskThread === opened ? (
        <Page threadRef={{ environmentId, threadId: opened }} />
      ) : null}
    </View>
  );
}

function Page(props: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId } = props.threadRef;
  // A covered screen lets the PM threads go.
  const focused = useIsFocused();
  const read = useAtomValue(deskPmQuestionsAtom(focused ? props.threadRef : null));
  const unconfirmed = useAtomValue(unconfirmedEnvironmentAtom(environmentId));
  const current = useMemo(() => currentDeskPmQuestions(read, unconfirmed), [read, unconfirmed]);
  const [held, setHeld] = useState<DeskPmHeldScreen>({ data: undefined, returning: false });
  const next = holdDeskPmScreen(held, current, focused);
  if (next !== held) setHeld(next);
  const rereading = focused && next.returning;
  useEffect(() => {
    if (!rereading) return;
    const timer = setTimeout(
      () => setHeld((latest) => ({ ...latest, returning: false })),
      REREAD_MS,
    );
    return () => clearTimeout(timer);
  }, [rereading]);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const size = useTextRoles();
  // Every line follows the Appearance text size.
  const type = (role: TextRole) => ({
    fontSize: size(role),
    lineHeight: Math.round(size(role) * 1.4),
  });
  const theme = useTheme();
  const m = useMessages();
  if (next.data === undefined) return null;
  const model = deskPmScreenModel(next.data, m(msg("PM")));
  const open = (go: DeskPmGo) => navigation.push("Thread", deskPmOpenParams(environmentId, go));
  return (
    <ScrollPage gap={8} paddingHorizontal={16} paddingTop={8} paddingBottom={24}>
      {model.empty ? (
        <Text
          key="empty"
          {...type("body")}
          color={theme.muted}
          textAlign="center"
          numberOfLines={0}
          layout={{ paddingTop: 24 }}
        >
          {m(msg("No open questions"))}
        </Text>
      ) : null}
      {model.notices.map((notice) => {
        const label = `${notice.name} · ${m(LINK_LABELS[notice.kind])}`;
        return (
          <View
            key={notice.key}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              minHeight: 44,
              padding: 10,
              borderWidth: 1,
            }}
            style={{
              background: theme.warningBackground,
              cornerRadius: 14,
              borderColor: theme.warningBorder,
            }}
          >
            {notice.kind === "secret" ? (
              <Icon name="lock.fill" size={14} color={theme.warningForeground} />
            ) : null}
            <View layout={{ flex: 1, gap: 2 }}>
              <Text {...type("footnote")} color={theme.foreground} numberOfLines={0}>
                {label}
              </Text>
              {notice.read ? (
                <Text {...type("caption")} color={theme.muted} numberOfLines={0}>
                  {m(msg("Handled only in the PM thread"))}
                </Text>
              ) : null}
            </View>
            <Icon name="arrow.up.right" size={14} color={theme.primaryText} />
            <DeskPmTap
              label={`${label}. ${m(msg`Open ${{ pm: notice.name }}`)}`}
              onPress={() => open(notice.go)}
            />
          </View>
        );
      })}
      {model.cards.map((card) => {
        const eyebrow = [
          card.name,
          m(card.blocking ? msg("Waiting on you") : msg("Posted · PM keeps working")),
          ...(card.subject ? [card.subject] : []),
        ].join(" · ");
        return (
          <Card key={card.key}>
            <Text {...type("micro")} fontWeight="bold" color={theme.primaryText} numberOfLines={0}>
              {eyebrow.toUpperCase()}
            </Text>
            {card.questions.map((question) => {
              const threadRef = { environmentId, threadId: card.go.threadId };
              return (
                <View key={question.id} layout={{ gap: 8 }}>
                  {question.header ? (
                    <Text
                      {...type("caption")}
                      fontWeight="medium"
                      color={theme.muted}
                      numberOfLines={0}
                    >
                      {question.header}
                    </Text>
                  ) : null}
                  <MessageMarkdown threadRef={threadRef} text={question.text} lineBreaks />
                  {question.multiSelect ? (
                    <Text {...type("caption")} color={theme.muted} numberOfLines={0}>
                      {m(msg("Select all that apply"))}
                    </Text>
                  ) : null}
                  <GroupedSection>
                    {question.options.map((option) => (
                      <View key={option.key} layout={{ gap: 2, padding: 12 }}>
                        <Text {...type("body")} color={theme.foreground} numberOfLines={0}>
                          {option.label}
                        </Text>
                        {option.description ? (
                          <Text {...type("footnote")} color={theme.secondary} numberOfLines={0}>
                            {option.description}
                          </Text>
                        ) : null}
                        {option.preview ? (
                          <MessageMarkdown threadRef={threadRef} text={option.preview} lineBreaks />
                        ) : null}
                      </View>
                    ))}
                  </GroupedSection>
                </View>
              );
            })}
            <Text {...type("label")} color={theme.muted} numberOfLines={0}>
              {m(msg`Read only here. Answer this question in the ${{ pm: card.name }} thread.`)}
            </Text>
            {/* Not the shared Button: a screen reader cannot activate it. */}
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                minHeight: 44,
                padding: 8,
              }}
              style={{ background: theme.primary, cornerRadius: 22 }}
            >
              <Icon name="arrow.up.right" size={18} color={theme.primaryForeground} />
              <Text
                {...type("body")}
                fontWeight="medium"
                color={theme.primaryForeground}
                textAlign="center"
                numberOfLines={0}
                layout={{ flexShrink: 1 }}
              >
                {m(msg("Go to this question"))}
              </Text>
              <DeskPmTap
                label={`${m(msg("Go to this question"))}. ${m(msg`Open ${{ pm: card.name }}`)}`}
                onPress={() => open(card.go)}
              />
            </View>
          </Card>
        );
      })}
    </ScrollPage>
  );
}
