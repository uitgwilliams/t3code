import "~/index.css";

import { createRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { commands, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";

vi.mock("~/hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
  useClientSettings: () => false,
}));
vi.mock("../SidebarStageBackdrop", () => ({
  StageBackdropButtonArt: () => null,
  useSidebarStageBackdropVariant: () => null,
}));

import {
  CollapsedComposerStopAction,
  ComposerPrimaryActions,
  type ComposerStopHandle,
  useComposerStopPhase,
} from "./ComposerPrimaryActions";

function setup() {
  return {
    compact: true,
    canOperateThread: true,
    pendingAction: null,
    isRunning: true,
    canInterrupt: true,
    canResume: false,
    isSendBusy: false,
    sendDisabledReason: null,
    isEnvironmentUnavailable: false,
    isPreparingWorktree: false,
    hasSendableContent: false,
    onPreviousPendingQuestion: vi.fn(),
    onInterrupt: vi.fn(),
    onResume: vi.fn(),
    onSubmitMessage: vi.fn(),
  } satisfies ComponentProps<typeof ComposerPrimaryActions>;
}

it.each(["resume", "draft", "question"] as const)(
  "keeps repeat Stop clicks from reaching the action that replaces it (%s)",
  async (mode) => {
    const props = setup();
    const submit = vi.fn();
    const pendingAction =
      mode === "question"
        ? {
            questionIndex: 0,
            isLastQuestion: true,
            canAdvance: true,
            isResponding: false,
            isComplete: true,
          }
        : null;
    const view = (overrides: Partial<ComponentProps<typeof ComposerPrimaryActions>> = {}) => (
      <form
        style={{ display: "flex", justifyContent: "flex-end", width: "400px" }}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <ComposerPrimaryActions {...props} pendingAction={pendingAction} {...overrides} />
      </form>
    );
    await using screen = await render(view());
    using _timers = fakeTimers();
    const stop = screen
      .getByRole("button", { name: "Stop generation" })
      .element() as HTMLButtonElement;
    const { x, y, width, height } = stop.getBoundingClientRect();
    const target = () =>
      document.elementFromPoint(x + width / 2, y + height / 2)?.closest("button");
    await act(() => stop.click());
    await act(() =>
      (
        screen.getByRole("button", { name: "Stopping", exact: true }).element() as HTMLButtonElement
      ).click(),
    );
    expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
    expect(props.onInterrupt).toHaveBeenCalledTimes(1);
    await screen.rerender(
      view({
        isRunning: false,
        canInterrupt: false,
        canResume: true,
        hasSendableContent: mode === "draft",
      }),
    );
    const action = { resume: "Resume thread", draft: "Submit message", question: "Submit" }[mode];
    expect(screen.getByRole("button", { name: "Stop generation" }).query()).toBeNull();
    expect(target()).toBe(screen.getByRole("button", { name: action, exact: true }).element());
    await act(() => {
      for (let i = 0; i < 20; i++) target()?.click();
    });
    await act(() => vi.advanceTimersByTime(499));
    await act(() => target()?.click());
    expect(props.onResume).not.toHaveBeenCalled();
    expect(props.onSubmitMessage).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTime(1));
    await act(() => target()?.click());
    expect(
      { resume: props.onResume, draft: props.onSubmitMessage, question: submit }[mode],
    ).toHaveBeenCalledTimes(1);
    await screen.rerender(view());
    expect(screen.getByRole("button", { name: "Stop generation" }).element()).toBeEnabled();
  },
);

it("shows a shortcut stop as Stopping without guarding the action that replaces Stop", async () => {
  const props = setup();
  const stopRef = createRef<ComposerStopHandle>();
  await using screen = await render(<ComposerPrimaryActions {...props} stopRef={stopRef} />);
  await act(() => stopRef.current?.requestStop());
  await act(() => stopRef.current?.requestStop());
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  expect(props.onInterrupt).toHaveBeenCalledTimes(1);
  await screen.rerender(
    <ComposerPrimaryActions
      {...props}
      stopRef={stopRef}
      isRunning={false}
      canInterrupt={false}
      canResume
    />,
  );
  await act(() =>
    (screen.getByRole("button", { name: "Resume thread" }).element() as HTMLButtonElement).click(),
  );
  expect(props.onResume).toHaveBeenCalledTimes(1);
});

it("allows retry after ten seconds and protects a late stop", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  using _timers = fakeTimers();
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await act(() => vi.advanceTimersByTime(9_999));
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await act(() => vi.advanceTimersByTime(1));
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(
    <ComposerPrimaryActions {...props} isRunning={false} canInterrupt={false} canResume />,
  );
  await act(() =>
    (screen.getByRole("button", { name: "Resume thread" }).element() as HTMLButtonElement).click(),
  );
  expect(props.onInterrupt).toHaveBeenCalledTimes(2);
  expect(props.onResume).not.toHaveBeenCalled();
});

it("keeps a pending stop when the run id clears and resets it for a different run", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} runId="first" />);
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(<ComposerPrimaryActions {...props} runId={null} />);
  expect(screen.getByRole("button", { name: "Stopping", exact: true }).element()).toBeDisabled();
  await screen.rerender(<ComposerPrimaryActions {...props} runId="second" />);
  expect(screen.getByRole("button", { name: "Stop generation" }).element()).toBeEnabled();
});

it.each(["steer", "queue"] as const)(
  "keeps Stop beside Send while a turn runs with a draft and lets deliberate Send dispatch right after stop (%s)",
  async (followUpBehavior) => {
    const props = setup();
    const submit = vi.fn();
    const sendLabel = followUpBehavior === "queue" ? "Queue message" : "Steer message";
    const view = (overrides: Partial<ComponentProps<typeof ComposerPrimaryActions>> = {}) => (
      <form
        style={{ display: "flex", justifyContent: "flex-end", gap: "8px", width: "400px" }}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <ComposerPrimaryActions
          {...props}
          followUpBehavior={followUpBehavior}
          hasSendableContent
          {...overrides}
        />
      </form>
    );
    await using screen = await render(view());
    using _timers = fakeTimers();

    const runningSend = screen.getByRole("button", { name: sendLabel });
    const stop = screen.getByRole("button", { name: "Stop generation" });
    await expect.element(runningSend).toBeVisible();
    await expect.element(stop).toBeVisible();

    const stopRect = stop.element().getBoundingClientRect();
    const sendRectBefore = runningSend.element().getBoundingClientRect();
    expect(stopRect.right).toBeLessThanOrEqual(sendRectBefore.left);

    await act(() => (runningSend.element() as HTMLButtonElement).click());
    expect(props.onSubmitMessage).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(props.onInterrupt).not.toHaveBeenCalled();

    await act(() => (stop.element() as HTMLButtonElement).click());
    expect(props.onInterrupt).toHaveBeenCalledTimes(1);
    expect(props.onSubmitMessage).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    await expect
      .element(screen.getByRole("button", { name: "Stopping", exact: true }))
      .toBeDisabled();

    await screen.rerender(view({ isRunning: false, canInterrupt: false }));
    await expect
      .element(screen.getByRole("button", { name: "Stop generation" }))
      .not.toBeInTheDocument();
    const idleSend = screen.getByRole("button", { name: "Submit message" });
    await expect.element(idleSend).toBeVisible();
    expect(idleSend.element().getBoundingClientRect().left).toBe(sendRectBefore.left);

    // Deliberate click immediately after Stop lands dispatches without waiting 500ms.
    await act(() => (idleSend.element() as HTMLButtonElement).click());
    expect(props.onSubmitMessage).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(2);

    // Deliberate keyboard activation immediately after Stop lands also dispatches.
    (idleSend.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(props.onSubmitMessage).toHaveBeenCalledTimes(3);
    expect(submit).toHaveBeenCalledTimes(3);
  },
);

it("allows keyboard Send immediately even when Stop replaced the primary button", async () => {
  const props = setup();
  const submit = vi.fn();
  const view = (overrides: Partial<ComponentProps<typeof ComposerPrimaryActions>> = {}) => (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <ComposerPrimaryActions {...props} {...overrides} />
    </form>
  );
  await using screen = await render(view());
  using _timers = fakeTimers();
  await act(() =>
    (
      screen.getByRole("button", { name: "Stop generation" }).element() as HTMLButtonElement
    ).click(),
  );
  await screen.rerender(view({ isRunning: false, canInterrupt: false, hasSendableContent: true }));
  const send = screen
    .getByRole("button", { name: "Submit message" })
    .element() as HTMLButtonElement;
  send.focus();
  await userEvent.keyboard(" ");
  expect(props.onSubmitMessage).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
});

it("keeps Stop reachable in the collapsed composer and lets deliberate Send dispatch right after stop", async () => {
  const onInterrupt = vi.fn();
  const onSend = vi.fn();
  const collapsed = (overrides: { canInterrupt?: boolean; hasSendableContent?: boolean } = {}) => (
    <div style={{ display: "flex", justifyContent: "flex-end", width: "320px" }}>
      <CollapsedComposerStopAction
        canOperateThread
        canInterrupt={overrides.canInterrupt ?? true}
        runId="run"
        hasSendableContent={overrides.hasSendableContent ?? false}
        isEditingQueuedMessage={false}
        onInterrupt={onInterrupt}
      >
        <button type="button" onClick={onSend}>
          Send message
        </button>
      </CollapsedComposerStopAction>
    </div>
  );
  await using screen = await render(collapsed({ hasSendableContent: true }));
  using _timers = fakeTimers();
  const send = screen.getByRole("button", { name: "Send message" });
  const stop = screen.getByRole("button", { name: "Stop generation" });
  await expect.element(send).toBeVisible();
  await expect.element(stop).toBeVisible();

  const stopRect = stop.element().getBoundingClientRect();
  const sendRectBefore = send.element().getBoundingClientRect();
  expect(stopRect.right).toBeLessThanOrEqual(sendRectBefore.left);

  await act(() => (send.element() as HTMLButtonElement).click());
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onInterrupt).not.toHaveBeenCalled();

  await act(() => (stop.element() as HTMLButtonElement).click());
  expect(onInterrupt).toHaveBeenCalledTimes(1);
  expect(onSend).toHaveBeenCalledTimes(1);
  await expect
    .element(screen.getByRole("button", { name: "Stopping", exact: true }))
    .toBeDisabled();

  await screen.rerender(collapsed({ canInterrupt: false, hasSendableContent: true }));
  await expect
    .element(screen.getByRole("button", { name: "Stop generation" }))
    .not.toBeInTheDocument();
  const sendAfter = screen.getByRole("button", { name: "Send message" });
  await expect.element(sendAfter).toBeVisible();
  expect(sendAfter.element().getBoundingClientRect().left).toBe(sendRectBefore.left);

  // Deliberate click and keyboard activation right after Stop lands both dispatch immediately.
  await act(() => (sendAfter.element() as HTMLButtonElement).click());
  expect(onSend).toHaveBeenCalledTimes(2);
  (sendAfter.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(onSend).toHaveBeenCalledTimes(3);

  await screen.rerender(collapsed({ canInterrupt: true, hasSendableContent: false }));
  await expect
    .element(screen.getByRole("button", { name: "Send message" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Stop generation" })).toBeVisible();
});

it("sends a draft pasted while an empty composer's interrupt is pending", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} />);
  using _timers = fakeTimers();
  await screen.getByRole("button", { name: "Stop generation" }).click();
  await screen.rerender(<ComposerPrimaryActions {...props} hasSendableContent />);
  await expect.element(screen.getByRole("button", { name: "Stopping" })).toBeDisabled();
  await screen.rerender(
    <ComposerPrimaryActions {...props} isRunning={false} canInterrupt={false} hasSendableContent />,
  );
  await screen.getByRole("button", { name: "Submit message" }).click();
  expect(props.onSubmitMessage).toHaveBeenCalledOnce();
});

it("keeps a second tap at the collapsed Stop position from resuming an empty thread", async () => {
  const onResume = vi.fn();
  const view = (canInterrupt: boolean) => (
    <div style={{ display: "flex", justifyContent: "flex-end", width: "320px" }}>
      <CollapsedComposerStopAction
        canOperateThread
        canInterrupt={canInterrupt}
        runId="run"
        hasSendableContent={false}
        isEditingQueuedMessage={false}
        onInterrupt={vi.fn()}
      >
        <button type="button" onClick={onResume}>
          Resume thread
        </button>
      </CollapsedComposerStopAction>
    </div>
  );
  await using screen = await render(view(true));
  using _timers = fakeTimers();
  const stop = screen.getByRole("button", { name: "Stop generation" });
  await stop.click();
  await screen.rerender(view(false));
  await commands.pointerDown();
  await commands.pointerUp();
  expect(onResume).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTime(500));
  await screen.getByRole("button", { name: "Resume thread" }).click();
  expect(onResume).toHaveBeenCalledOnce();
});

it("clears a pending Stop when switching threads even if the run id is unchanged", async () => {
  const props = setup();
  function ThreadActions({ threadKey }: { threadKey: string }) {
    const [stopPhase, requestStop] = useComposerStopPhase({
      threadKey,
      runId: null,
      canInterrupt: true,
      canOperateThread: true,
    });
    return <ComposerPrimaryActions {...props} stopPhase={stopPhase} onRequestStop={requestStop} />;
  }

  await using screen = await render(<ThreadActions threadKey="env:first" />);
  await screen.getByRole("button", { name: "Stop generation" }).click();
  await expect.element(screen.getByRole("button", { name: "Stopping" })).toBeDisabled();
  await screen.rerender(<ThreadActions threadKey="env:second" />);
  await screen.getByRole("button", { name: "Stop generation" }).click();
  expect(props.onInterrupt).toHaveBeenCalledTimes(2);
});

it("previews the action the held modifier selects after paste resets shortcut state", async () => {
  const props = setup();
  await using screen = await render(<ComposerPrimaryActions {...props} hasSendableContent />);
  const send = () => screen.getByRole("button", { name: /(Steer|Queue) message/ }).element();
  const modifier = navigator.platform.toLowerCase().includes("mac") ? "metaKey" : "ctrlKey";
  const key = modifier === "metaKey" ? "Meta" : "Control";

  await act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, [modifier]: true }));
    window.dispatchEvent(new Event("paste"));
    send().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, [modifier]: true }));
  });
  expect(send()).toHaveAccessibleName("Queue message");

  await act(() => window.dispatchEvent(new KeyboardEvent("keyup", { key })));
  expect(send()).toHaveAccessibleName("Steer message");
});
