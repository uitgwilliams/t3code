import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ProjectId,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import type * as Stream from "effect/Stream";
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

type ThreadShellPatch = Partial<
  Pick<OrchestrationV2ThreadShell, "delegatedFrom" | "lineage" | "createdBy">
>;

const threadPatches = vi.hoisted(() => new Map<string, ThreadShellPatch>());

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, contracts, { fakeDriver }, Effect, Layer, Stream] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("@t3tools/contracts"),
    import("../../test/fakeEnvironment"),
    import("effect/Effect"),
    import("effect/Layer"),
    import("effect/Stream"),
  ]);
  const patchShell = (shell: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell => {
    const patch = threadPatches.get(shell.id);
    return patch ? { ...shell, ...patch } : shell;
  };
  const wrappedDriver: FakeDriver = {
    ...fakeDriver,
    connect: (entry) =>
      fakeDriver.connect(entry).pipe(
        Effect.map((lease) => {
          const baseClient = lease.session.client;
          const client = new Proxy(baseClient, {
            get: (target, method, receiver) => {
              const fn = Reflect.get(target, method, receiver) as (input: never) => unknown;
              if (method === contracts.ORCHESTRATION_V2_WS_METHODS.subscribeShell) {
                return (input: never) =>
                  (fn(input) as Stream.Stream<OrchestrationV2ShellStreamItem>).pipe(
                    Stream.map((item) =>
                      item.kind === "snapshot"
                        ? {
                            ...item,
                            snapshot: {
                              ...item.snapshot,
                              threads: item.snapshot.threads.map(patchShell),
                            },
                          }
                        : item.kind === "thread.updated"
                          ? { ...item, thread: patchShell(item.thread) }
                          : item,
                    ),
                  );
              }
              if (method === contracts.ORCHESTRATION_V2_WS_METHODS.subscribeThread) {
                return (input: never) =>
                  (fn(input) as Stream.Stream<OrchestrationV2ThreadStreamItem>).pipe(
                    Stream.map((item) =>
                      item.kind === "snapshot"
                        ? {
                            ...item,
                            projection: {
                              ...item.projection,
                              thread: {
                                ...item.projection.thread,
                                ...threadPatches.get(item.projection.thread.id),
                              },
                            },
                          }
                        : item,
                    ),
                  );
              }
              return fn;
            },
          });
          return {
            ...lease,
            session: { ...lease.session, client: client as unknown as typeof lease.session.client },
          };
        }),
      ),
  };
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, wrappedDriver) };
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

it("shows LeadRunBanner only on delegated workers and routes typed and dictated direct messages", async () => {
  const lead = { ...threadWithHistory("project-lead-chat", 1), title: "Server PM" };
  const worker = threadWithHistory("project-lead-worker", 1);
  const subagentWorker = threadWithHistory("project-lead-subagent", 1);
  const humanInPmProject = threadWithHistory("human-in-pm-project", 1);
  const schedulesHolder = {
    ...threadWithHistory("server-schedules-holder", 1),
    title: "Server schedules",
  };
  const unrelatedAgent = threadWithHistory("unrelated-agent-thread", 1);
  const ordinaryProject = { id: ProjectId.make("ordinary-project"), title: "No Lead" };
  const ordinary = { ...threadWithHistory("ordinary-thread", 1), projectId: ordinaryProject.id };

  threadPatches.clear();
  threadPatches.set(worker.id, {
    delegatedFrom: { environmentId: ENVIRONMENT_ID, threadId: lead.id, title: lead.title },
    createdBy: "agent",
  });
  threadPatches.set(subagentWorker.id, {
    lineage: {
      rootThreadId: lead.id,
      parentThreadId: lead.id,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
  });
  threadPatches.set(schedulesHolder.id, { createdBy: "agent" });
  threadPatches.set(unrelatedAgent.id, { createdBy: "agent" });
  using _clearPatches = { [Symbol.dispose]: () => threadPatches.clear() };

  using _environment = installFakeEnvironment(
    [lead, worker, subagentWorker, humanInPmProject, schedulesHolder, unrelatedAgent, ordinary],
    {
      acceptCommands: true,
      leadThreadId: lead.id,
      extraProjects: [ordinaryProject],
    },
  );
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
  await expect
    .element(
      page.getByText("Direct to this thread: typed and dictated messages go here with !direct."),
    )
    .toBeVisible();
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
          text: "!direct Dictated worker prompt",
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
          text: "!direct Detached dictation",
        }),
      ),
    );
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: worker.id },
    });
    dictation.submit = null;
    await userEvent.click(editor);
    await userEvent.keyboard("Relocked dictation{Enter}");
    await vi.waitFor(() => expect(dictation.submit).not.toBeNull());
    await page.getByRole("button", { name: "Back to lead" }).click();
    await expect.element(editor).not.toBeInTheDocument();
    await act(() => dictation.submit?.("Relocked dictation"));
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: worker.id,
          text: "Relocked dictation",
        }),
      ),
    );
  } finally {
    dictation.active = false;
    dictation.submit = null;
  }
  await userEvent.keyboard("{Enter}");
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(5);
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

  // Local subagent delegated by the PM also gets LeadRunBanner.
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: subagentWorker.id },
  });
  await expect.element(page.getByText(`Answer 0 for ${subagentWorker.id}.`)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Message lead" })).toBeVisible();
  await expect.element(editor).not.toBeInTheDocument();

  // Human threads, schedules holder, and non-delegated agent threads in the PM project never get LeadRunBanner.
  for (const nonWorker of [humanInPmProject, schedulesHolder, unrelatedAgent]) {
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: nonWorker.id },
    });
    await expect.element(page.getByText(`Answer 0 for ${nonWorker.id}.`)).toBeVisible();
    await expect.element(editor).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Message lead" }))
      .not.toBeInTheDocument();
  }

  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: humanInPmProject.id },
  });
  await userEvent.click(editor);
  await userEvent.keyboard("Human peer prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: humanInPmProject.id,
        text: "Human peer prompt",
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
