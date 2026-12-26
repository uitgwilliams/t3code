import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { pendingRequestResponseError } from "@t3tools/client-runtime/errors";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";
import { makeThreadErrorSetter, type LocalThreadErrorEntry } from "../ChatView.logic";
import { createPendingResponseErrors } from "./usePendingThreadRequests";

it("clears owned response errors on retry and resolution without restoring a late refusal", () => {
  const environmentId = EnvironmentId.make("env");
  const threadId = ThreadId.make("thread");
  const requestId = RuntimeRequestId.make("request");
  const ref = { environmentId, threadId };
  const otherRef = { environmentId, threadId: ThreadId.make("other") };
  const key = scopedThreadKey(ref);
  let errors: Record<string, LocalThreadErrorEntry> = {};
  const setError = makeThreadErrorSetter({
    routeThreadRef: otherRef,
    routeThreadKey: scopedThreadKey(otherRef),
    serverThreadRef: otherRef,
    draftId: null,
    setLocalServerErrorsByThreadKey: (update) => {
      errors = typeof update === "function" ? update(errors) : update;
    },
    setLocalDraftErrorsByDraftId: () => {
      throw new Error("Unexpected draft error");
    },
  });
  const responses = createPendingResponseErrors();
  using _subscription = { [Symbol.dispose]: responses.subscribe() };
  const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
  const pending = () => announce([{ id: requestId, status: "pending" }]);
  const resolved = () => announce([{ id: requestId, status: "resolved" }]);
  let retained = 0;
  const begin = () => {
    retained++;
    return responses.begin({ ...ref, requestId }, setError, () => {
      retained--;
    });
  };
  const message = () => errors[key]?.message ?? null;

  pending();
  begin()("Refused");
  expect(message()).toBe("Refused");

  const interrupted = begin();
  expect(message()).toBeNull();
  interrupted(pendingRequestResponseError(AsyncResult.failure(Cause.interrupt()), threadId));
  expect(message()).toBeNull();
  expect(retained).toBe(0);

  begin()("Refused again");
  begin()(pendingRequestResponseError(AsyncResult.success(undefined), threadId));
  expect(message()).toBeNull();

  begin()("Refused again");
  setError(otherRef.threadId, "Unrelated error");
  resolved();
  expect(message()).toBeNull();
  expect(errors[scopedThreadKey(otherRef)]?.message).toBe("Unrelated error");

  pending();
  const late = begin();
  resolved();
  late("Refused after resolution");
  expect(message()).toBeNull();
  expect(retained).toBe(0);
});
