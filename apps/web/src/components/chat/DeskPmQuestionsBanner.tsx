import { useAtomValue } from "@effect/atom-react";
import type { DeskPmQuestion, DeskPmQuestions } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ArrowUpRightIcon, LockIcon } from "lucide-react";
import { type ComponentProps, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { deskPmQuestionsAtom } from "../../state/threads";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

type LinkOnly =
  | DeskPmQuestions["links"][number]["kind"]
  | DeskPmQuestions["unknown"][number]["reason"];

const questionKey = (entry: DeskPmQuestion) => `${entry.threadId}:${entry.requestId}`;

type Pm = { readonly ref: ScopedThreadRef; readonly name: string };

function PmLink({
  threadRef,
  label,
  ...props
}: Omit<ComponentProps<"a">, "href" | "target"> & { threadRef: ScopedThreadRef; label: string }) {
  // The rest is the button styling that `Button render` passes in.
  return (
    <Link {...props} to="/$environmentId/$threadId" params={buildThreadRouteParams(threadRef)}>
      {label}
      <ArrowUpRightIcon aria-hidden />
    </Link>
  );
}

/** A secret, an approval, or a PM that cannot be read: its name, what it is, and the way there. */
function PmNotice(props: { pm: Pm; kind: LinkOnly }) {
  const gt = useGT();
  const { ref, name } = props.pm;
  const label: Record<LinkOnly, string> = {
    secret: gt`Secret entry waiting`,
    approval: gt`Approval waiting`,
    question: gt`Question waiting`,
    other: gt`Waiting on you`,
    loading: gt`Loading questions`,
    disconnected: gt`Disconnected`,
    failed: gt`Questions could not be loaded`,
  };
  const notRead =
    props.kind === "loading" || props.kind === "disconnected" || props.kind === "failed";
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-0.5">
      {props.kind === "secret" ? <LockIcon aria-hidden className="size-3 text-warning" /> : null}
      <span className="min-w-0 flex-1 basis-32 wrap-anywhere">
        <strong className="font-medium">{name}</strong> · {label[props.kind]}
        {notRead ? null : (
          <span className="ms-2 text-muted-foreground">{gt`Handled only in the PM thread`}</span>
        )}
      </span>
      <Button
        size="xs-multiline"
        variant="link"
        className="max-w-full shrink text-start wrap-anywhere"
        render={<PmLink threadRef={ref} label={gt`Open ${{ pm: name }}`} />}
      />
    </li>
  );
}

function QuestionState({ blocking }: { blocking: boolean }) {
  const gt = useGT();
  return (
    <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-2xs text-muted-foreground">
      {blocking ? gt`Waiting on you` : gt`Posted · PM keeps working`}
    </span>
  );
}

/** Two options may share a label, so each repeat of one gets its own key. */
function labelKeys() {
  const seen = new Map<string, number>();
  return (label: string) => {
    const count = seen.get(label) ?? 0;
    seen.set(label, count + 1);
    return `${count}:${label}`;
  };
}

/** One request in full. Everything here is for reading: there is no way to answer from it. */
function QuestionCard({ pm, entry }: { pm: Pm; entry: DeskPmQuestion }) {
  const gt = useGT();
  const { ref, name } = pm;
  const [expanded, setExpanded] = useState(true);
  return (
    <>
      <ComposerBanner.Row
        render={
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} />
        }
      >
        <ComposerBanner.Content className="flex-wrap">
          <strong className="min-w-0 font-medium wrap-anywhere">{name}</strong>
          <QuestionState blocking={entry.blocking} />
          {entry.subject ? <span className="wrap-anywhere">· {entry.subject}</span> : null}
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <ComposerBanner.ToggleIcon expanded={expanded} />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      {expanded ? (
        <div className="space-y-3 px-2 pt-1 pb-1.5">
          {entry.questions.map((question) => {
            const optionKey = labelKeys();
            return (
              <div key={question.id} className="space-y-1.5">
                {question.header ? (
                  <p className="text-2xs font-medium text-muted-foreground">{question.header}</p>
                ) : null}
                <ChatMarkdown
                  text={question.question}
                  cwd={undefined}
                  threadRef={ref}
                  lineBreaks
                  className="text-sm wrap-anywhere"
                />
                {question.multiSelect ? (
                  <p className="text-2xs text-muted-foreground">
                    <T>Select all that apply</T>
                  </p>
                ) : null}
                <ol className="space-y-1">
                  {question.options.map((option, index) => (
                    <li key={optionKey(option.label)} className="flex gap-2 wrap-anywhere">
                      <span aria-hidden className="w-3 flex-none text-muted-foreground">
                        {index + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium" dir={textDirection(option.label)}>
                          {option.label}
                        </p>
                        {option.description !== option.label ? (
                          <p
                            className="text-2xs text-secondary-label"
                            dir={textDirection(option.description)}
                          >
                            {option.description}
                          </p>
                        ) : null}
                        {option.preview ? (
                          <ChatMarkdown
                            text={option.preview}
                            cwd={undefined}
                            threadRef={ref}
                            lineBreaks
                            className="mt-1 text-xs"
                          />
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ol>
              </div>
            );
          })}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
            <p className="min-w-0 text-muted-foreground wrap-anywhere">
              <T>
                Read only here. Answer this question in the <Var>{name}</Var> thread.
              </T>
            </p>
            <Button size="xs" render={<PmLink threadRef={ref} label={gt`Go to this question`} />} />
          </div>
        </div>
      ) : null}
    </>
  );
}

function QuestionTab(props: {
  name: string;
  entry: DeskPmQuestion;
  open: boolean;
  onShow: () => void;
}) {
  const gt = useGT();
  return (
    <Button
      size="xs-multiline"
      className="max-w-full shrink text-start wrap-anywhere"
      variant={props.open ? "secondary" : "ghost"}
      aria-pressed={props.open}
      onClick={props.onShow}
    >
      {props.name} · {props.entry.blocking ? gt`Waiting` : gt`Posted`}
    </Button>
  );
}

function QuestionPreview(props: { name: string; entry: DeskPmQuestion; onShow: () => void }) {
  const gt = useGT();
  const { name } = props;
  return (
    <li className="flex items-center gap-2 border-t px-2 py-0.5">
      <p className="min-w-0 flex-1 truncate">
        <strong className="font-medium">{name}</strong> · {props.entry.questions[0]?.question}
      </p>
      <Button
        size="xs"
        variant="link"
        aria-label={gt`Show the question from ${{ pm: name }}`}
        onClick={props.onShow}
      >
        {gt`Show`}
      </Button>
    </li>
  );
}

/** The PMs' open questions, above Desk's message box. Empty on every other thread. */
export function DeskPmQuestionsBanner({ threadRef }: { threadRef: ScopedThreadRef }) {
  const data = useAtomValue(deskPmQuestionsAtom(threadRef));
  return <DeskPmQuestionsCard environmentId={threadRef.environmentId} data={data} />;
}

/** Read only. */
export function DeskPmQuestionsCard(props: {
  environmentId: EnvironmentId;
  data: DeskPmQuestions;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const { questions, links, unknown, names } = props.data;
  const [pinned, setPinned] = useState<DeskPmQuestion | null>(null);
  const openRef = useRef<HTMLDivElement>(null);
  const focused = useRef<Element | null>(null);
  const pinnedKey = pinned && questionKey(pinned);
  const found = questions.find((entry) => questionKey(entry) === pinnedKey);
  const open = found ?? questions[0];
  const pin = (entry: DeskPmQuestion) => {
    if (questionKey(entry) !== pinnedKey) setPinned(entry);
  };
  // While a PM is still loading, the oldest so far stays unpinned: an older one may yet arrive.
  // While the pinned question's PM cannot be read, its pin waits and another shows unpinned.
  // Once pinned, or chosen with `show` or by focus, a later arrival does not take its place.
  const loading = unknown.some((entry) => entry.reason === "loading");
  const held = !found && unknown.some((entry) => entry.threadId === pinned?.threadId);
  if (!loading && !held && open) pin(open);
  // A tab or Show button can go away under focus; the open card takes it over.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps DOM focus on the card when the list removes the focused button
  useLayoutEffect(() => {
    if (focused.current === null || focused.current.isConnected) return;
    focused.current = null;
    if (document.activeElement === document.body) openRef.current?.focus();
  });
  const pm = (threadId: DeskPmQuestion["threadId"]): Pm => ({
    ref: { environmentId, threadId },
    name: names[threadId] ?? gt`PM`,
  });
  // The button that was pressed may go away, so focus follows the card it opened.
  const show = (entry: DeskPmQuestion) => {
    flushSync(() => setPinned(entry));
    openRef.current?.focus();
  };
  if (questions.length + links.length + unknown.length === 0) return null;
  return (
    <ComposerBanner.Attachment
      role="region"
      aria-label={gt`PM questions`}
      onFocus={(event) => {
        focused.current = event.target;
      }}
      // Removing the focused button may also blur it, and so does leaving the window; keep both.
      onBlur={({ target }) => {
        queueMicrotask(() => {
          if (focused.current === target && target.isConnected && document.activeElement !== target)
            focused.current = null;
        });
      }}
    >
      <ComposerBanner.Root>
        {links.length + unknown.length > 0 ? (
          <ComposerBanner.Scroll className="max-h-[min(8rem,20dvh)]">
            <ul className="rounded-lg bg-warning/8">
              {links.map((link) => (
                <PmNotice
                  key={`${link.threadId}:${link.kind}`}
                  pm={pm(link.threadId)}
                  kind={link.kind}
                />
              ))}
              {unknown.map((entry) => (
                <PmNotice key={entry.threadId} pm={pm(entry.threadId)} kind={entry.reason} />
              ))}
            </ul>
          </ComposerBanner.Scroll>
        ) : null}
        {open ? (
          <ComposerBanner.Scroll>
            {questions.length > 1 ? (
              <div className="flex flex-wrap items-center gap-1 px-2 py-1">
                <span className="me-1 font-medium">{gt`PM Questions (${{ count: questions.length }})`}</span>
                {questions.map((entry) => (
                  <QuestionTab
                    key={questionKey(entry)}
                    name={pm(entry.threadId).name}
                    entry={entry}
                    open={entry === open}
                    onShow={() => show(entry)}
                  />
                ))}
              </div>
            ) : null}
            <div
              ref={openRef}
              tabIndex={-1}
              className="outline-none"
              onFocus={(event) => {
                // Going into the card chooses it. The wrapper itself is only focused from here.
                if (event.target !== event.currentTarget) pin(open);
              }}
            >
              <QuestionCard key={questionKey(open)} pm={pm(open.threadId)} entry={open} />
            </div>
            <ul>
              {questions
                .filter((entry) => entry !== open)
                .map((entry) => (
                  <QuestionPreview
                    key={questionKey(entry)}
                    name={pm(entry.threadId).name}
                    entry={entry}
                    onShow={() => show(entry)}
                  />
                ))}
            </ul>
          </ComposerBanner.Scroll>
        ) : null}
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
