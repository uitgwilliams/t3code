import appCss from "../../index.css?inline";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Profiler, type DragEvent as ReactDragEvent } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { formatAssistantCitationForComposer } from "../../composer-logic";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { SidebarDraftBlock, useSidebarDrafts } from "./SidebarDraftBlock";
import { SharedTooltipProvider } from "../ui/shared-tooltip";

const NO_TERMINAL_LABELS: ReadonlyMap<string, string> = new Map();

function DraftBlock(props: {
  routeDraftId?: string | null;
  terminalLabels?: ReadonlyMap<string, string>;
  projectDisplayNameByKey?: ReadonlyMap<string, string>;
  onNavigateToDraft?: (draftId: DraftId) => void;
  onFileDropDraft?: (draftId: DraftId, files: File[]) => void;
}) {
  const routeDraftId = props.routeDraftId ?? null;
  const terminalLabels = props.terminalLabels ?? NO_TERMINAL_LABELS;
  const { draftIds, routeDraftComposer } = useSidebarDrafts(null, routeDraftId, terminalLabels);
  return (
    <SidebarDraftBlock
      draftIds={draftIds}
      routeDraftComposer={routeDraftComposer}
      terminalLabels={terminalLabels}
      jumpLabelByDraftId={null}
      projectDisplayNameByKey={props.projectDisplayNameByKey ?? new Map()}
      routeDraftId={routeDraftId}
      hiddenCount={0}
      expanded={false}
      onToggleExpanded={() => {}}
      onNavigateToDraft={props.onNavigateToDraft ?? vi.fn()}
      onDraftContextMenu={vi.fn()}
      onFileDropDraft={props.onFileDropDraft ?? vi.fn()}
    />
  );
}

it("keeps draft previews current through edits, promotion and removal", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-preview-environment");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("draft-preview-project"));
  const draftId = DraftId.make("draft-preview");
  const threadId = ThreadId.make("draft-preview-thread");
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <DraftBlock />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  await act(() => {
    initial.setProjectDraftThreadId(projectRef, draftId, { threadId });
    initial.setPrompt(draftId, "First draft preview");
  });
  await expect.element(row).toHaveAccessibleName("First draft preview, Unsent draft");

  const rendersBeforeOtherComposer = onRender.mock.calls.length;
  await act(() =>
    initial.setPrompt(scopeThreadRef(environmentId, ThreadId.make("other")), "Other composer"),
  );
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeOtherComposer);
  await act(() => initial.setPrompt(draftId, "Updated draft preview"));
  await expect.element(row).toHaveAccessibleName("Updated draft preview, Unsent draft");

  const quote = "Cache the parsed config per worktree.";
  const citation = formatAssistantCitationForComposer({
    version: 1,
    environmentId,
    threadId: ThreadId.make("source-thread"),
    messageId: MessageId.make("source-message"),
    text: quote,
    start: 0,
    end: quote.length,
    prefix: "",
    suffix: "",
  });
  await act(() => initial.setPrompt(draftId, `${citation}Why per worktree?`));
  await expect.element(row).toHaveAccessibleName(`${quote} Why per worktree?, Unsent draft`);

  await act(() => initial.markDraftThreadPromoting(draftId));
  await expect.element(row).not.toBeInTheDocument();
  await act(() => initial.clearDraftThread(draftId));

  const nextDraftId = DraftId.make("next-draft-preview");
  await act(() => {
    initial.setProjectDraftThreadId(projectRef, nextDraftId, { threadId: ThreadId.make("next") });
    initial.setPrompt(nextDraftId, "Next draft preview");
  });
  await expect.element(row).toHaveAccessibleName("Next draft preview, Unsent draft");
  await act(() => initial.clearDraftThread(nextDraftId));
  await expect.element(row).not.toBeInTheDocument();
});

it("lays a right-to-left project name out right to left beside the draft preview", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-rtl-environment");
  const projectId = ProjectId.make("draft-rtl-project");
  const draftId = DraftId.make("draft-rtl");
  const projectName = "مشروع الموقع الجديد";
  await using screen = await render(
    <ul>
      <DraftBlock
        projectDisplayNameByKey={new Map([[`${environmentId}:${projectId}`, projectName]])}
      />
    </ul>,
  );

  await act(() => {
    initial.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, {
      threadId: ThreadId.make("draft-rtl-thread"),
    });
    initial.setPrompt(draftId, "Plan the launch");
  });

  await expect.element(screen.getByText(projectName)).toHaveAttribute("dir", "rtl");
});

it("keeps long project names clear of the discard button on touch screens", async () => {
  using stack = new DisposableStack();
  const initial = useComposerDraftStore.getState();
  stack.defer(() => useComposerDraftStore.setState(initial, true));
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const style = document.createElement("style");
  // Exercise coarse-pointer styles without changing the shared browser page.
  style.textContent = appCss.replaceAll(/@media\s*\(pointer:\s*coarse\)/g, "@media all");
  expect(style.textContent).not.toBe(appCss);
  document.head.append(style);
  stack.defer(() => style.remove());
  const environmentId = EnvironmentId.make("draft-touch-environment");
  const names = [
    "مشروع الموقع الجديد طويل للغاية للاختبار",
    "A very long project name for testing truncation",
  ];
  const projectNames = new Map<string, string>();
  for (const [index, name] of names.entries()) {
    const projectId = ProjectId.make(`draft-touch-project-${index}`);
    const draftId = DraftId.make(`draft-touch-${index}`);
    projectNames.set(`${environmentId}:${projectId}`, name);
    initial.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId);
    initial.setPrompt(draftId, `Draft ${index}`);
  }
  await using screen = await render(
    <SharedTooltipProvider>
      <ul className="w-64">
        <DraftBlock projectDisplayNameByKey={projectNames} />
      </ul>
    </SharedTooltipProvider>,
  );
  for (const [index, name] of names.entries()) {
    const row = screen.getByRole("button", { name: new RegExp(`^Draft ${index}`) });
    const label = row.getByText(name).element();
    const button = row.getByRole("button", { name: "Discard draft" }).element();
    const range = document.createRange();
    range.selectNodeContents(label);
    const textRight = Math.min(
      range.getBoundingClientRect().right,
      label.getBoundingClientRect().right,
    );
    expect(textRight).toBeLessThanOrEqual(button.getBoundingClientRect().left);
  }
});

it("keeps the project name visible on touch screens while the row or discard button has keyboard focus", async () => {
  using stack = new DisposableStack();
  const initial = useComposerDraftStore.getState();
  stack.defer(() => useComposerDraftStore.setState(initial, true));
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const style = document.createElement("style");
  // Exercise coarse-pointer styles without changing the shared browser page.
  style.textContent = appCss
    .replaceAll(/@media\s+not\s+(?:all\s+and\s+)?\(pointer:\s*coarse\)/g, "@media not all")
    .replaceAll(/@media\s*\(pointer:\s*coarse\)/g, "@media all");
  expect(style.textContent).not.toBe(appCss);
  document.head.append(style);
  stack.defer(() => style.remove());
  const environmentId = EnvironmentId.make("draft-touch-focus-environment");
  const projectId = ProjectId.make("draft-touch-focus-project");
  const projectName = "General";
  const draftId = DraftId.make("draft-touch-focus");
  initial.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId);
  initial.setPrompt(draftId, "Focus me");
  await using screen = await render(
    <SharedTooltipProvider>
      <ul className="w-64">
        <DraftBlock
          projectDisplayNameByKey={new Map([[`${environmentId}:${projectId}`, projectName]])}
        />
      </ul>
    </SharedTooltipProvider>,
  );
  const row = screen.getByRole("button", { name: /^Focus me/ });
  const projectLabel = row.getByText(projectName);
  (row.element() as HTMLElement).focus();
  await userEvent.tab();
  const discard = row.getByRole("button", { name: "Discard draft" });
  await expect.element(discard).toHaveFocus();
  await expect.element(projectLabel).toBeVisible();
});

it("does not re-render while typing in the open draft", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("open-draft-environment");
  const draftId = DraftId.make("open-draft");
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("open-draft-project")),
    draftId,
    { threadId: ThreadId.make("open-draft-thread") },
  );
  initial.setPrompt(draftId, "Frozen preview");
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <DraftBlock routeDraftId={draftId} />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).toHaveAccessibleName("Frozen preview, Unsent draft");

  const rendersBeforeTyping = onRender.mock.calls.length;
  await act(() => initial.setPrompt(draftId, "Frozen preview, now edited"));
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeTyping);
  await expect.element(row).toHaveAccessibleName("Frozen preview, Unsent draft");
});

it("claims file drags so the sidebar folder drop zone leaves them alone", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-drop-environment");
  const draftId = DraftId.make("draft-drop");
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("draft-drop-project")),
    draftId,
    { threadId: ThreadId.make("draft-drop-thread") },
  );
  initial.setPrompt(draftId, "Drop an image here");
  // SidebarFolderDrop only steps aside for drags a row already prevented.
  const claimedByRow: Record<string, boolean> = {};
  const recordClaim = (event: ReactDragEvent) => {
    claimedByRow[event.type] = event.defaultPrevented;
  };
  const onFileDropDraft = vi.fn();
  await using screen = await render(
    <div onDragEnter={recordClaim} onDragOver={recordClaim} onDrop={recordClaim}>
      <ul>
        <DraftBlock onFileDropDraft={onFileDropDraft} />
      </ul>
    </div>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).toBeInTheDocument();

  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(["png"], "shot.png", { type: "image/png" }));
  for (const type of ["dragenter", "dragover", "drop"]) {
    row
      .element()
      .dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
  }

  expect(claimedByRow).toEqual({ dragenter: true, dragover: true, drop: true });
  expect(onFileDropDraft).toHaveBeenCalledWith(draftId, [
    expect.objectContaining({ name: "shot.png" }),
  ]);
});

it("truncates long drafts before the project and discards by mouse or keyboard", async () => {
  using stack = new DisposableStack();
  const initial = useComposerDraftStore.getState();
  stack.defer(() => useComposerDraftStore.setState(initial, true));
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const environmentId = EnvironmentId.make("draft-actions-environment");
  const projectId = ProjectId.make("draft-actions-project");
  const projectName = "General";
  const longPrompt = "Investigate why the nightly backup ran twice and review the scheduler logs.";
  const draftIds = [DraftId.make("mouse-draft"), DraftId.make("keyboard-draft")];
  for (const [index, id] of draftIds.entries()) {
    initial.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), id, {
      createdAt: `2026-01-0${2 - index}T00:00:00.000Z`,
    });
    initial.setPrompt(id, index === 0 ? longPrompt : "Press Space to discard");
  }
  const onNavigateToDraft = vi.fn();
  await using screen = await render(
    <SharedTooltipProvider>
      <ul className="w-64">
        <DraftBlock
          projectDisplayNameByKey={new Map([[`${environmentId}:${projectId}`, projectName]])}
          onNavigateToDraft={onNavigateToDraft}
        />
      </ul>
    </SharedTooltipProvider>,
  );
  const mouseRow = screen.getByRole("button", { name: new RegExp(`^${longPrompt}`) });
  const preview = mouseRow.getByText(longPrompt).element();
  const projectLabel = mouseRow.getByText(projectName);
  const projectRect = projectLabel.element().getBoundingClientRect();
  const previewRect = preview.getBoundingClientRect();
  expect(preview.scrollWidth).toBeGreaterThan(preview.clientWidth);
  expect(getComputedStyle(preview).textOverflow).toBe("ellipsis");
  expect(previewRect.right).toBeLessThan(projectRect.left);
  expect(projectRect.right).toBeLessThan(mouseRow.element().getBoundingClientRect().right);
  expect(mouseRow.element().getBoundingClientRect().height).toBe(32);

  (mouseRow.element() as HTMLElement).focus();
  await userEvent.tab();
  const mouseDiscard = mouseRow.getByRole("button", { name: "Discard draft" });
  await expect.element(mouseDiscard).toHaveFocus();
  await expect.element(projectLabel).not.toBeVisible();
  await mouseDiscard.click();
  await expect.element(mouseRow).not.toBeInTheDocument();

  const keyboardRow = screen.getByRole("button", { name: /^Press Space to discard/ });
  (keyboardRow.element() as HTMLElement).focus();
  await userEvent.tab();
  const discard = keyboardRow.getByRole("button", { name: "Discard draft" });
  await expect.element(discard).toHaveFocus();
  await userEvent.keyboard(" ");
  await expect.element(keyboardRow).not.toBeInTheDocument();
  expect(onNavigateToDraft).not.toHaveBeenCalled();
});
