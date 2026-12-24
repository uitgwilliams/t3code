import type { DeskPmQuestion, DeskPmQuestions } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { DeskPmQuestionsCard } from "./DeskPmQuestionsBanner";

const LONG = `Matches the last soak window. ${"Then wait and read the latency graph. ".repeat(12)}End.`;

function asked(
  pm: string,
  id: string,
  text: string,
  extra: Partial<DeskPmQuestion> = {},
): DeskPmQuestion {
  return {
    threadId: ThreadId.make(pm),
    projectId: ProjectId.make("project"),
    requestId: RuntimeRequestId.make(id),
    createdAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
    blocking: true,
    questions: [
      {
        id: "q",
        header: "Header",
        question: text,
        options: [{ label: "Ten percent", description: LONG }],
      },
    ],
    ...extra,
  };
}

const environmentId = EnvironmentId.make("env");
const card = (part: Partial<DeskPmQuestions>) => (
  <DeskPmQuestionsCard
    environmentId={environmentId}
    data={{
      questions: [],
      links: [],
      unknown: [],
      names: { "pm-a": "Router PM", "pm-b": "Setup PM", "pm-c": "Billing PM" },
      ...part,
    }}
  />
);

async function mount(part: Partial<DeskPmQuestions>) {
  const screen = await render(card(part));
  const update = (next: Partial<DeskPmQuestions>) => screen.rerender(card(next));
  return Object.assign(screen, { update });
}

it("V-2 renders nothing when there is nothing to show", async () => {
  await using screen = await mount({});
  expect(screen.container.querySelector("[data-slot], [role=region], a, button")).toBeNull();
});

it("V-3 shows who asks, the state, the subject and every question and option in full", async () => {
  const entry = asked("pm-a", "1", "What share should the first slot get?", { subject: "Canary" });
  const second = {
    id: "q2",
    header: "Window",
    question: "When should it start?",
    options: [{ label: "Tonight", description: "After the backup", preview: "Preview body" }],
  };
  await using screen = await mount({
    questions: [{ ...entry, questions: [...entry.questions, second] }],
  });
  const text = () => screen.container.textContent;
  for (const part of [
    "Router PM",
    "Waiting on you",
    "Canary",
    "What share should the first slot get?",
    "Ten percent",
    LONG,
    "When should it start?",
    "Tonight",
    "After the backup",
    "Preview body",
  ]) {
    await expect.poll(text).toContain(part);
  }
  await screen.update({ questions: [{ ...entry, blocking: false }] });
  expect(text()).toContain("Posted · PM keeps working");
});

it("V-4 keeps one question open, oldest first, until it is closed or another is shown", async () => {
  const first = asked("pm-a", "1", "First question");
  const second = asked("pm-b", "2", "Second question");
  await using screen = await mount({ questions: [first, second] });
  const open = () => screen.container.querySelector("ol")!.closest("[tabindex='-1']")!.textContent;
  expect(open()).toContain("First question");
  const link = screen.getByRole("link", { name: "Go to this question" }).element() as HTMLElement;
  link.focus();
  await screen.update({ questions: [asked("pm-c", "0", "Older question"), first, second] });
  expect(open()).toContain("First question");
  expect(document.activeElement).toBe(link);
  await screen.getByRole("button", { name: "Show the question from Setup PM" }).click();
  expect(open()).toContain("Second question");
  expect(document.activeElement?.textContent).toContain("Second question");
  await screen.update({ questions: [first] });
  expect(open()).toContain("First question");
});

it("V-5 goes to the PM thread with one click", async () => {
  await using screen = await mount({ questions: [asked("pm-a", "1", "First question")] });
  expect(screen.container.textContent).toContain(
    "Read only here. Answer this question in the Router PM thread.",
  );
  const link = screen.getByRole("link", { name: "Go to this question" });
  // Looks like a button: the arrow sits beside the words, not below them.
  expect(link.element().getAttribute("data-slot")).toBe("button");
  await link.click();
  await expect.poll(() => screen.router!.state.location.pathname).toBe("/env/pm-a");
});

it("V-6 offers no way to answer", async () => {
  await using screen = await mount({ questions: [asked("pm-a", "1", "First question")] });
  expect(
    screen.container.querySelector(
      "input, textarea, select, [contenteditable], [role=radio], [role=checkbox]",
    ),
  ).toBeNull();
  // The one button opens and closes the card; the option is text outside any control.
  const buttons = screen.container.querySelectorAll("button");
  expect(buttons).toHaveLength(1);
  expect(buttons[0]!.getAttribute("aria-expanded")).toBe("true");
  const option = screen.getByText("Ten percent").element();
  expect(option.closest("button, a, label")).toBeNull();
});

it("V-7 V-8 shows secrets, approvals and unreadable questions as a name, a kind and a link", async () => {
  await using screen = await mount({
    links: [
      { threadId: ThreadId.make("pm-c"), kind: "secret" },
      { threadId: ThreadId.make("pm-a"), kind: "approval" },
      { threadId: ThreadId.make("pm-b"), kind: "question" },
    ],
  });
  const rows = [...screen.container.querySelectorAll("li")].map((row) => row.textContent);
  expect(rows).toEqual([
    "Billing PM · Secret entry waitingHandled only in the PM threadOpen Billing PM",
    "Router PM · Approval waitingHandled only in the PM threadOpen Router PM",
    "Setup PM · Question waitingHandled only in the PM threadOpen Setup PM",
  ]);
  await expect
    .element(screen.getByRole("link", { name: "Open Setup PM" }))
    .toHaveAttribute("href", "/env/pm-b");
});

it("V-9 says when a PM is loading, disconnected or failed", async () => {
  await using screen = await mount({
    unknown: [
      { threadId: ThreadId.make("pm-a"), reason: "loading" },
      { threadId: ThreadId.make("pm-b"), reason: "disconnected" },
      { threadId: ThreadId.make("pm-c"), reason: "failed" },
    ],
  });
  const rows = [...screen.container.querySelectorAll("li")].map((row) => row.textContent);
  expect(rows).toEqual([
    "Router PM · Loading questionsOpen Router PM",
    "Setup PM · DisconnectedOpen Setup PM",
    "Billing PM · Questions could not be loadedOpen Billing PM",
  ]);
});

it("V-10 V-11 renders agent text without live HTML inside a labelled region", async () => {
  await using screen = await mount({
    questions: [asked("pm-a", "1", 'Safe? <script>x()</script><img src="x" onerror="x()">')],
  });
  await expect.element(screen.getByRole("region", { name: "PM questions" })).toBeInTheDocument();
  expect(screen.container.querySelector("script, [onerror]")).toBeNull();
});

it("V-1 is itself the banner attachment, so the composer column can keep it clear", async () => {
  await using screen = await mount({
    questions: [asked("pm-a", "1", "First question")],
    links: [{ threadId: ThreadId.make("pm-c"), kind: "secret" }],
  });
  // ComposerBanner.Column drops the composer overlap only for a direct child of this kind.
  const region = screen.getByRole("region", { name: "PM questions" }).element();
  expect(region.getAttribute("data-slot")).toBe("composer-banner-attachment");
  expect(
    screen.container.querySelectorAll('[data-slot="composer-banner-attachment"]'),
  ).toHaveLength(1);
});

const olderThan = asked("pm-a", "1", "Older question");
const newerThan = asked("pm-b", "2", "Newer question", {
  createdAt: DateTime.makeUnsafe("2026-11-02T00:00:00.000Z"),
});
const openCard = (container: HTMLElement) =>
  container.querySelector("[aria-expanded]")?.textContent ?? "";

it("V-4 opens the oldest when a newer PM loads first", async () => {
  await using screen = await mount({
    questions: [newerThan],
    unknown: [{ threadId: olderThan.threadId, reason: "loading" }],
  });
  await screen.update({ questions: [olderThan, newerThan] });
  expect(openCard(screen.container)).toContain("Router PM");
});

it("V-4 keeps the user's choice made while a PM is still loading", async () => {
  const third = asked("pm-c", "3", "Third question", {
    createdAt: DateTime.makeUnsafe("2026-11-03T00:00:00.000Z"),
  });
  const loading = [{ threadId: olderThan.threadId, reason: "loading" }] as const;
  await using screen = await mount({ questions: [newerThan, third], unknown: loading });
  await screen.getByRole("button", { name: "Show the question from Billing PM" }).click();
  await screen.update({ questions: [olderThan, newerThan, third] });
  expect(openCard(screen.container)).toContain("Billing PM");
});

it("V-4 does not wait for a disconnected or failed PM", async () => {
  for (const reason of ["disconnected", "failed"] as const) {
    const unknown = [{ threadId: olderThan.threadId, reason }];
    await using screen = await mount({ questions: [newerThan], unknown });
    await screen.update({ questions: [olderThan, newerThan] });
    expect(openCard(screen.container)).toContain("Setup PM");
  }
});

it("V-3 keeps both of two options that share a label, and always shows the header", async () => {
  const entry = asked("pm-a", "1", "Which one?");
  const question = (options: ReadonlyArray<{ label: string; description: string }>) => ({
    ...entry,
    questions: [{ ...entry.questions[0]!, options }],
  });
  const first = { label: "Same", description: "First meaning" };
  const second = { label: "Same", description: "Second meaning" };
  await using screen = await mount({ questions: [question([first, second])] });
  await screen.update({
    questions: [question([{ label: "Other", description: "Other" }, first, second])],
  });
  const options = [...screen.container.querySelectorAll("ol > li")].map((li) => li.textContent);
  expect(options).toEqual(["1Other", "2SameFirst meaning", "3SameSecond meaning"]);
  expect(screen.container.textContent).toContain("Header");
});

it("V-3 V-6 says when several options can be chosen, in words only", async () => {
  const entry = asked("pm-a", "1", "Which ones?");
  const multi = { ...entry, questions: [{ ...entry.questions[0]!, multiSelect: true }] };
  await using screen = await mount({ questions: [multi] });
  expect(screen.container.textContent).toContain("Select all that apply");
  expect(screen.container.querySelector("input, [role=checkbox]")).toBeNull();
  await screen.update({ questions: [entry] });
  expect(screen.container.textContent).not.toContain("Select all that apply");
});
