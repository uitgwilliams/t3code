import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ProjectId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { testWithCleanComposerDrafts as it } from "../../test/cleanComposerDrafts";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const dictation = vi.hoisted(() => ({
  active: false,
  submit: null as ((transcript: string) => void) | null,
}));

vi.mock("../speech/useEnvironmentSpeechInput", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../speech/useEnvironmentSpeechInput")>();
  return {
    ...actual,
    useEnvironmentSpeechInput: (...args: Parameters<typeof actual.useEnvironmentSpeechInput>) => {
      const speech = actual.useEnvironmentSpeechInput(...args);
      return dictation.active
        ? {
            ...speech,
            blocksSubmission: true,
            submitAfterDictation: (submit: (transcript: string) => void) => {
              dictation.submit = submit;
            },
          }
        : speech;
    },
  };
});

it("prefills the project lead without sending and prefixes an explicit worker message", async () => {
  const lead = threadWithHistory("project-lead-chat", 1);
  const worker = threadWithHistory("project-lead-worker", 1);
  const ordinaryProject = { id: ProjectId.make("ordinary-project"), title: "No Lead" };
  const ordinary = { ...threadWithHistory("ordinary-thread", 1), projectId: ordinaryProject.id };
  using _environment = installFakeEnvironment([lead, worker, ordinary], {
    acceptCommands: true,
    leadThreadId: lead.id,
    extraProjects: [ordinaryProject],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    followUpBehavior: "queue",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${worker.id}`] }),
  );
  const leadRef = scopeThreadRef(ENVIRONMENT_ID, lead.id);
  const workerRef = scopeThreadRef(ENVIRONMENT_ID, worker.id);
  useComposerDraftStore.getState().setPrompt(workerRef, "Restored worker draft");
  useComposerDraftStore.getState().setPrompt(leadRef, "Existing draft");
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${worker.id}.`)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();
  await expect.element(page.getByTestId("composer-editor")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Message lead" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();
  expect(useComposerDraftStore.getState().getComposerDraft(leadRef)?.prompt).toMatch(
    /^Existing draft\n\nRe: \[.*\]\(.*project-lead-worker.*\)\n$/,
  );
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
  await expect.element(page.getByRole("button", { name: "Message lead" })).not.toBeInTheDocument();
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: worker.id },
  });
  await page.getByRole("button", { name: "Send here anyway" }).click();
  await expect.element(editor).toBeVisible();
  await expect.element(editor).toHaveTextContent("Restored worker draft");
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
  await userEvent.click(editor);
  await userEvent.keyboard("{Control>}a{/Control}Explicit worker prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "!direct Explicit worker prompt",
      }),
    ),
  );
  expect(useComposerDraftStore.getState().getComposerDraft(leadRef)?.prompt).toContain(
    "Existing draft",
  );
  const running = { ...worker.runs[0]!, status: "running" as const, completedAt: null };
  await act(() => emitThreadEvent(worker.id, { type: "run.updated", payload: running }));
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("Queued worker prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: worker.id,
        dispatchMode: { type: "queue_after_active" },
        text: "!direct Queued worker prompt",
      }),
    ),
  );
  dictation.active = true;
  try {
    await userEvent.click(editor);
    await userEvent.keyboard("Dictated worker prompt{Enter}");
    await vi.waitFor(() => expect(dictation.submit).not.toBeNull());
    await act(() => dictation.submit?.("Dictated worker prompt"));
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: worker.id,
          text: "Dictated worker prompt",
        }),
      ),
    );
    dictation.submit = null;
    await userEvent.click(editor);
    await userEvent.keyboard("Detached dictation{Enter}");
    await vi.waitFor(() => expect(dictation.submit).not.toBeNull());
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: lead.id },
    });
    await act(() => dictation.submit?.("Detached dictation"));
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: worker.id,
          text: "Detached dictation",
        }),
      ),
    );
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: worker.id },
    });
  } finally {
    dictation.active = false;
    dictation.submit = null;
  }
  await page.getByRole("button", { name: "Back to lead" }).click();
  await expect.element(editor).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(4);
  await page.getByRole("button", { name: "Message lead" }).click();
  await expect.element(editor).toHaveFocus();
  useComposerDraftStore.getState().setPrompt(leadRef, "Prompt to lead");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: lead.id,
        text: "Prompt to lead",
      }),
    ),
  );
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: ordinary.id },
  });
  await expect.element(page.getByText(`Answer 0 for ${ordinary.id}.`)).toBeVisible();
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Message lead" })).not.toBeInTheDocument();
});
