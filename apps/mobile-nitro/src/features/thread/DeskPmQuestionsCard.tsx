import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { deskPmQuestionsAtom } from "../../state/deskPmQuestions.ts";
import { unconfirmedEnvironmentAtom } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  currentDeskPmQuestions,
  type DeskPmNoticeKind,
  type DeskPmPress,
  deskPmCardModel,
  openDeskPmQuestion,
  type PinnedQuestion,
  pinQuestion,
} from "./deskPmQuestions.logic.ts";
import { useScreenSize } from "./embedWidth.ts";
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

const NOOP_SELECT = () => {};

/** An invisible native button over its parent: the tap, and what a screen reader says for it. */
function Tap(props: { readonly label: string; readonly onPress: () => void }) {
  return (
    <MenuOverlay
      items={[]}
      onSelect={NOOP_SELECT}
      accessibilityTitle={props.label}
      onPress={props.onPress}
    />
  );
}

/** The PMs' open questions, above Desk's message box. Read only; nothing on any other thread. */
export function DeskPmQuestionsCard(props: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId } = props.threadRef;
  // A covered Desk lets the PM threads go.
  const focused = useIsFocused();
  const read = useAtomValue(deskPmQuestionsAtom(focused ? props.threadRef : null));
  const unconfirmed = useAtomValue(unconfirmedEnvironmentAtom(environmentId));
  const data = currentDeskPmQuestions(read, unconfirmed);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { height } = useScreenSize();
  const theme = useTheme();
  const m = useMessages();
  const [collapsed, setCollapsed] = useState(false);
  const [pinned, setPinned] = useState<PinnedQuestion | null>(null);
  const selection = openDeskPmQuestion(data, pinned);
  if (selection.pinned !== pinned) setPinned(selection.pinned);
  const { notices, card, previews } = deskPmCardModel(
    data,
    selection.open,
    collapsed,
    m(msg("PM")),
  );
  if (notices.length === 0 && !card) return null;
  const press = (action: DeskPmPress) => {
    if (action.type === "toggle") {
      setCollapsed((value) => !value);
    } else if (action.type === "show") {
      setPinned(pinQuestion(action.entry));
    } else {
      const { threadId, name: title } = action;
      navigation.push("Thread", { environmentId, threadId, title, subtitle: "" });
    }
  };
  const eyebrow =
    card &&
    [
      card.name,
      m(card.blocking ? msg("Waiting on you") : msg("Posted · PM keeps working")),
      ...(card.subject ? [card.subject] : []),
    ].join(" · ");
  const body = card?.body;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      // About a third of the screen, so the end of the conversation stays in view.
      layout={{ flex: undefined, maxHeight: Math.round(height * 0.35) }}
    >
      <ScrollViewContent layout={{ gap: 8 }}>
        {notices.map((notice) => {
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
                <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
                  {label}
                </Text>
                {notice.read ? (
                  <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                    {m(msg("Handled only in the PM thread"))}
                  </Text>
                ) : null}
              </View>
              <Icon name="arrow.up.right" size={14} color={theme.primaryText} />
              <Tap
                label={`${label}. ${m(msg`Open ${{ pm: notice.name }}`)}`}
                onPress={() => press(notice.press)}
              />
            </View>
          );
        })}
        {card ? (
          <Card>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 32 }}>
              <Text
                fontSize={11}
                fontWeight="bold"
                color={theme.primaryText}
                numberOfLines={0}
                layout={{ flex: 1 }}
              >
                {eyebrow?.toUpperCase()}
              </Text>
              <Icon name={body ? "chevron.down" : "chevron.up"} size={14} color={theme.icon} />
              <Tap
                label={`${eyebrow}. ${m(body ? msg("Hide") : msg("Show"))}`}
                onPress={() => press(card.fold)}
              />
            </View>
            {body?.questions.map((question) => {
              const threadRef = { environmentId, threadId: selection.open!.threadId };
              return (
                <View key={question.id} layout={{ gap: 8 }}>
                  {question.header ? (
                    <Text fontSize={12} fontWeight="medium" color={theme.muted} numberOfLines={0}>
                      {question.header}
                    </Text>
                  ) : null}
                  <MessageMarkdown threadRef={threadRef} text={question.text} lineBreaks />
                  {question.multiSelect ? (
                    <Text fontSize={12} color={theme.muted}>
                      {m(msg("Select all that apply"))}
                    </Text>
                  ) : null}
                  <GroupedSection>
                    {question.options.map((option) => (
                      <View key={option.key} layout={{ gap: 2, padding: 12 }}>
                        <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
                          {option.label}
                        </Text>
                        {option.description ? (
                          <Text
                            fontSize={14}
                            lineHeight={20}
                            color={theme.secondary}
                            numberOfLines={0}
                          >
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
            {body ? (
              <>
                <Text fontSize={13} color={theme.muted} numberOfLines={0}>
                  {m(msg`Read only here. Answer this question in the ${{ pm: card.name }} thread.`)}
                </Text>
                <Button
                  label={m(msg("Go to this question"))}
                  tone="primary"
                  icon="arrow.up.right"
                  fullWidth
                  onPress={() => press(body.go)}
                />
              </>
            ) : null}
          </Card>
        ) : null}
        {previews.map((preview) => (
          <View
            key={preview.key}
            layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
          >
            <Text fontSize={14} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
              {`${preview.name} · ${preview.text}`}
            </Text>
            <Text fontSize={14} fontWeight="medium" color={theme.primaryText}>
              {m(msg("Show"))}
            </Text>
            <Tap
              label={m(msg`Show the question from ${{ pm: preview.name }}`)}
              onPress={() => press(preview.press)}
            />
          </View>
        ))}
      </ScrollViewContent>
    </ScrollView>
  );
}
