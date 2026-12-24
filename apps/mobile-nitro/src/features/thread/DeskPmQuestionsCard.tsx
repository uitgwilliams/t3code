import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, useKeyboardInset, View } from "nitro-ui-renderer";
import { useLayoutEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { deskPmQuestionsAtom } from "../../state/deskPmQuestions.ts";
import { serverEnvironment } from "../../state/server.ts";
import { unconfirmedEnvironmentAtom } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { type TextRole, useTextRoles } from "../../ui/typography.ts";
import {
  currentDeskPmQuestions,
  type DeskPmHeld,
  type DeskPmNoticeKind,
  type DeskPmPress,
  deskPmCardModel,
  deskPmCardLayout,
  deskPmShown,
  deskPmStackRoom,
  openDeskPmQuestion,
  pressDeskPmCard,
  showsDeskPmQuestions,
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

interface Props {
  readonly threadRef: ScopedThreadRef;
  /** How tall the composer's stack may be with the card in it; see `deskPmStackRoom`. */
  readonly onStackRoom: (room: number | undefined) => void;
}

/** The PMs' open questions, above Desk's message box. Read only; nothing on any other thread. */
export function DeskPmQuestionsCard(props: Props) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.threadRef.environmentId));
  return showsDeskPmQuestions(config, props.threadRef.threadId) ? (
    <DeskPmQuestions {...props} />
  ) : null;
}

function DeskPmQuestions(props: Props) {
  const { environmentId } = props.threadRef;
  // A covered Desk lets the PM threads go.
  const focused = useIsFocused();
  const read = useAtomValue(deskPmQuestionsAtom(focused ? props.threadRef : null));
  const unconfirmed = useAtomValue(unconfirmedEnvironmentAtom(environmentId));
  const data = currentDeskPmQuestions(read, unconfirmed);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { height } = useScreenSize();
  const { top } = useSafeArea("top");
  const keyboard = useKeyboardInset();
  const size = useTextRoles();
  // Every line of the card follows the Appearance text size.
  const type = (role: TextRole) => ({
    fontSize: size(role),
    lineHeight: Math.round(size(role) * 1.4),
  });
  const theme = useTheme();
  const m = useMessages();
  const [held, setHeld] = useState<DeskPmHeld>({ pinned: null, collapsed: false });
  const { collapsed } = held;
  const shown = deskPmShown(focused, keyboard);
  const selection = openDeskPmQuestion(data, held.pinned, shown);
  if (selection.pinned !== held.pinned) setHeld({ ...held, pinned: selection.pinned });
  const model = deskPmCardModel(data, selection.open, collapsed, m(msg("PM")));
  const { notices, card, previews } = model;
  // Undefined exactly when the card renders nothing, so the stack is bounded only around it.
  const room = deskPmStackRoom(height, top, keyboard, model);
  const { onStackRoom } = props;
  useLayoutEffect(() => {
    onStackRoom(room);
    return () => onStackRoom(undefined);
  }, [onStackRoom, room]);
  // Null, not unmounted: behind the keyboard there is no gap either, the choice and fold stay, and
  // the PM threads stay read, so the card is back at once.
  if (room === undefined) return null;
  const press = (action: DeskPmPress) => {
    if (action.type === "open") {
      const { threadId, name: title } = action;
      navigation.push("Thread", { environmentId, threadId, title, subtitle: "" });
    } else {
      setHeld((current) => pressDeskPmCard(current, action));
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
      layout={deskPmCardLayout(height)}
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
                {...type("micro")}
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
            {body ? (
              <>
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
                  <Tap
                    label={`${m(msg("Go to this question"))}. ${m(msg`Open ${{ pm: card.name }}`)}`}
                    onPress={() => press(body.go)}
                  />
                </View>
              </>
            ) : null}
          </Card>
        ) : null}
        {previews.map((preview) => (
          <View
            key={preview.key}
            layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
          >
            <Text
              {...type("footnote")}
              color={theme.secondary}
              numberOfLines={1}
              layout={{ flex: 1 }}
            >
              {`${preview.name} · ${preview.text}`}
            </Text>
            <Text {...type("footnote")} fontWeight="medium" color={theme.primaryText}>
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
