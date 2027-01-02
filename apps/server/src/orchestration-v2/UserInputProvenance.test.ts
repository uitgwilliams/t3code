import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import {
  canAgentAnswerQuestion,
  PrivateWorkspacePreparation,
  type AnsweringClientContext,
} from "./UserInputProvenance.ts";

type TargetThread = Parameters<typeof canAgentAnswerQuestion>[1];

const childId = ThreadId.make("child");
const sessionId = "linked-session";
const senderThread = {
  environmentId: EnvironmentId.make("parent-environment"),
  threadId: ThreadId.make("parent"),
};
const linked = { sessionId, senderThread, delegatedChildThreadId: childId };
const parent = {
  authKind: "mcpClient",
  agentOriginated: true,
  sessionId,
  linked,
} satisfies AnsweringClientContext;
const child = {
  id: childId,
  creationSource: "mcp",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: childId },
  delegatedFrom: { ...senderThread, title: "Parent" },
  linkOrigin: { sessionId, label: "Parent environment" },
} satisfies TargetThread;

describe("canAgentAnswerQuestion for a linked parent", () => {
  it("allows matching delegation provenance", () => {
    expect(canAgentAnswerQuestion(parent, child)).toBe(true);
  });

  const refusals: ReadonlyArray<{
    reason: string;
    responder?: Partial<AnsweringClientContext>;
    thread?: Partial<TargetThread>;
  }> = [
    {
      reason: "the link session differs",
      thread: { linkOrigin: { ...child.linkOrigin, sessionId: "other-session" } },
    },
    {
      reason: "the sender environment differs",
      responder: {
        linked: {
          ...linked,
          senderThread: { ...senderThread, environmentId: EnvironmentId.make("other-environment") },
        },
      },
    },
    {
      reason: "the sender thread differs",
      responder: {
        linked: { ...linked, senderThread: { ...senderThread, threadId: ThreadId.make("other") } },
      },
    },
    {
      reason: "the delegated child ID differs",
      responder: { linked: { ...linked, delegatedChildThreadId: ThreadId.make("other-child") } },
    },
    { reason: "the child has no link origin", thread: { linkOrigin: undefined } },
    { reason: "the child has no delegating parent", thread: { delegatedFrom: undefined } },
    {
      reason: "the child is a local subagent",
      thread: { lineage: { ...child.lineage, relationshipToParent: "subagent" } },
    },
  ];

  it.each(refusals)("refuses when $reason", ({ responder, thread }) => {
    expect(canAgentAnswerQuestion({ ...parent, ...responder }, { ...child, ...thread })).toBe(
      false,
    );
  });
});

it.effect("PrivateWorkspacePreparation defaults to false and enables only when provided", () =>
  Effect.gen(function* () {
    expect(yield* PrivateWorkspacePreparation).toBe(false);
    expect(
      yield* Effect.provideService(PrivateWorkspacePreparation, true)(PrivateWorkspacePreparation),
    ).toBe(true);
  }),
);
