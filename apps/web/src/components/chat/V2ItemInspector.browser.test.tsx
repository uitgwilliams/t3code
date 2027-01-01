import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { V2ItemInspector } from "./V2ItemInspector";

it.each(["command_execution", "dynamic_tool"] as const)(
  "replaces visible %s output in an open inspector",
  async (type) => {
    const threadId = ThreadId.make("expiry-thread");
    const id = TurnItemId.make("expiry-item");
    const now = DateTime.makeUnsafe("2026-11-01T00:00:00Z");
    const output = "This result was visible before expiry.";
    const call = {
      id,
      threadId,
      nodeId: null,
      runId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      output,
    } as const;
    const item =
      type === "command_execution"
        ? { ...call, type, input: "printf fixture", exitCode: 0 }
        : { ...call, type, input: "fixture argument", toolName: "fixture" };
    const projected = {
      position: 0,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: id,
      item,
    } satisfies OrchestrationV2ProjectedTurnItem;
    const environmentId = EnvironmentId.make("expiry-environment");
    await using screen = await render(
      <V2ItemInspector environmentId={environmentId} projectedItem={projected} />,
    );
    await expect.element(screen.getByText(output)).toBeVisible();

    await screen.rerender(
      <V2ItemInspector
        environmentId={environmentId}
        projectedItem={{ ...projected, item: { ...item, outputExpired: true } }}
      />,
    );
    await expect.element(screen.getByText("Output expired")).toBeVisible();
    await expect.element(screen.getByText(output)).not.toBeInTheDocument();
    await expect.element(screen.getByText(/printf fixture|fixture argument/u)).toBeVisible();
  },
);
