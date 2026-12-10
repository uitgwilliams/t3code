import { it, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { make } from "./McpToolExposure.ts";

it("lists coordinator tools directly only in proxy mode", () => {
  const exposure = make(
    () => [],
    () => Effect.void,
  );
  for (const name of [
    "t3_thread_send",
    "t3_thread_organize",
    "t3_thread_read",
    "t3_thread_list",
    "pull_request_read",
    "watch_pull_request",
    "unwatch_pull_request",
    "link_pull_request",
  ]) {
    expect(exposure.isListed("session", name, "deferred-proxy")).toBe(true);
    expect(exposure.isListed("session", name, "deferred")).toBe(false);
  }
  expect(exposure.isListed("session", "preview_open", "deferred-proxy")).toBe(false);
});
