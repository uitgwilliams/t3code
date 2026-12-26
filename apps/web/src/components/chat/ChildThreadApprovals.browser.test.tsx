import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ respond: vi.fn(), approvalsAtom: null as unknown }));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
  threadEnvironment: { respondToApproval: {} },
}));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

function setup(message: string) {
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error(message))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Compile task",
      approval: {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    },
  ]);
  return thread;
}

it.each([
  ["Child environment offline", "Child environment offline"],
  ["", "Failed to submit approval decision."],
  [
    'Refused: the approval request in thread "Compile task" (child) is still open. Only the user can approve or decline it. Do not retry.',
    "This device can't answer this request. Open this thread on another device where you're signed in and answer it there.",
  ],
])(
  "shows the decision error and clears it when the user retries (%s)",
  async (message, expected) => {
    const thread = setup(message);
    await using screen = await render(
      <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
    );
    await screen.getByRole("button", { name: "Approve", exact: true }).click();
    await expect.element(screen.getByRole("alert")).toHaveTextContent(expected);
    await screen.getByRole("button", { name: "Approve", exact: true }).click();
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  },
);
