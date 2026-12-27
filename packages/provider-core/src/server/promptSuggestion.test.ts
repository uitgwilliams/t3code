import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";

import type { ProviderAdapterTurnInput } from "./ProviderAdapter.ts";
import {
  canSuggestPrompt,
  offerablePromptSuggestion,
  promptSuggestionSource,
  repeatsAttachmentPrompt,
} from "./promptSuggestion.ts";

const FIXED_TIME = DateTime.makeUnsafe("2026-03-24T00:00:00.000Z");

function makeAppThread(
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  const id = overrides.id ?? ThreadId.make("thread:ordinary");
  const instanceId = ProviderInstanceId.make("test-provider");
  return {
    id,
    projectId: ProjectId.make("project:alpha"),
    title: "Ordinary thread",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeTurnInput(
  overrides: Partial<ProviderAdapterTurnInput> = {},
): ProviderAdapterTurnInput {
  const appThread = overrides.appThread ?? makeAppThread();
  const instanceId = appThread.providerInstanceId;
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread:1"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: instanceId,
    providerSessionId: null,
    appThreadId: appThread.id,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
  };
  return {
    appThread,
    threadId: appThread.id,
    runId: RunId.make("run:1"),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make("attempt:1"),
    rootNodeId: NodeId.make("node:1"),
    providerThread,
    message: {
      messageId: MessageId.make("message:1"),
      text: "Continue the task.",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: appThread.modelSelection,
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/workspace",
    },
    ...overrides,
  };
}

describe("repeatsAttachmentPrompt", () => {
  it("rejects the attachment-only placeholder after a text-only turn", () => {
    const turn = {
      message: {
        messageId: MessageId.make("message:follow-up"),
        text: "Thanks, now fix the bug.",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
    } as const;
    assert.isTrue(repeatsAttachmentPrompt(turn, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT));
    assert.isTrue(
      repeatsAttachmentPrompt(turn, `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`),
    );
    assert.isTrue(
      repeatsAttachmentPrompt(turn, "[User attached one or more files without additional text.]"),
    );
    assert.isFalse(repeatsAttachmentPrompt(turn, "Run the tests."));
  });
});

describe("project lead prompt suggestions", () => {
  it("suppresses canSuggestPrompt and offerablePromptSuggestion for a project lead thread", () => {
    const leadTurn = makeTurnInput({ isProjectLead: true });
    assert.isFalse(canSuggestPrompt(leadTurn));
    assert.isNull(offerablePromptSuggestion(leadTurn, "Run the tests."));
  });

  it("allows suggestions for ordinary and unreadable-lead turns, and blocks delegated children", () => {
    const ordinary = makeTurnInput({ isProjectLead: false });
    assert.isTrue(canSuggestPrompt(ordinary));
    assert.equal(offerablePromptSuggestion(ordinary, "  Run the tests. "), "Run the tests.");

    const unreadableLead = makeTurnInput();
    assert.isTrue(canSuggestPrompt(unreadableLead));
    assert.equal(offerablePromptSuggestion(unreadableLead, "Run the tests."), "Run the tests.");

    const leadId = ThreadId.make("thread:lead");
    const delegatedChild = makeTurnInput({
      isProjectLead: false,
      appThread: makeAppThread({
        id: ThreadId.make("thread:child"),
        lineage: {
          parentThreadId: leadId,
          relationshipToParent: "subagent",
          rootThreadId: leadId,
        },
        delegatedFrom: {
          environmentId: EnvironmentId.make("env:local"),
          threadId: leadId,
          title: "Project lead",
        },
      }),
    });
    assert.isFalse(canSuggestPrompt(delegatedChild));
    assert.isNull(offerablePromptSuggestion(delegatedChild, "Run the tests."));
  });

  it("preserves isProjectLead across steered promptSuggestionSource", () => {
    const leadTurn = makeTurnInput({
      isProjectLead: true,
      message: {
        messageId: MessageId.make("message:agent"),
        text: "Automated wake.",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
      },
    });
    const steer = {
      messageId: MessageId.make("message:steer"),
      text: "Check the logs instead.",
      attachments: [],
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    const source = promptSuggestionSource(leadTurn, steer);
    assert.isTrue(source.isProjectLead);
    assert.isFalse(canSuggestPrompt(source));
    assert.isNull(offerablePromptSuggestion(source, "Run the tests."));
  });
});
