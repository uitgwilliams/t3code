import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { createRef } from "react";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { MessagesTimeline } from "./MessagesTimeline";
import "~/index.css";

it.each([
  { toolName: "Read", input: { file_path: "/repo/config.json" }, label: /Read .*config\.json/ },
  { toolName: "read_file", input: {}, label: /Read/i },
  { toolName: "Skill", input: { skill: "example" }, label: /example/i },
  { toolName: "cua.call_tool", input: { tool: "screenshot" }, label: /capture screenshot/i },
])("shows expired output in a $toolName row", async ({ toolName, input, label }) => {
  const id = TurnItemId.make(toolName);
  const threadId = ThreadId.make(toolName);
  const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: id,
        item: {
          id,
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: toolName === "cua.call_tool" ? "Capture screenshot" : null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00Z"),
          type: "dynamic_tool",
          toolName,
          input,
          outputOmitted: true,
          outputExpired: true,
        },
      },
    ],
    optimisticMessages: [],
  });
  const container = document.createElement("div");
  container.style.cssText = "height: 800px; width: 900px; display: flex; flex-direction: column;";
  await using screen = await render(
    <MessagesTimeline
      timelineEntries={timelineEntries}
      isWorking={false}
      listRef={createRef()}
      latestRun={null}
      turnDiffSummaries={[]}
      runs={[]}
      routeThreadKey={toolName}
      onOpenThread={() => {}}
      supportsConversationRollback={false}
      onRevertToTurnCount={() => {}}
      isRevertingCheckpoint={false}
      onImageExpand={() => {}}
      activeThreadEnvironmentId={EnvironmentId.make("environment-local")}
      markdownCwd={undefined}
      resolvedTheme="light"
      timestampFormat="locale"
      workspaceRoot="/repo"
      anchorMessageId={null}
      onAnchorReady={() => {}}
      onAnchorSizeChanged={() => {}}
      contentInsetEndAdjustment={0}
      emptyPlaceholderInset={0}
      liveFollowEnabled
      onIsAtEndChange={() => {}}
    />,
    { container },
  );
  const toggle = screen.getByRole("button", { name: label });
  await expect.element(toggle).toBeVisible();
  await act(async () => (toggle.element() as HTMLElement).click());
  await expect.element(screen.getByText("Output expired")).toBeVisible();
});
