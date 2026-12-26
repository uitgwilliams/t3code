import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";
import { McpInvocationContext } from "./McpInvocationContext.ts";

export const THREAD_CLI_MCP_CLIENT_NAME = "t3-thread-cli";

export const wantsFullListResponse = Effect.fn("ResponseDetail.wantsFullListResponse")(function* (
  detail: "full" | undefined,
) {
  if (detail === "full") return true;
  const scope = yield* McpInvocationContext;
  // Older peers and thread CLIs decode list records with the full schemas.
  if (scope.client?.linked === true) return true;
  const request = yield* Effect.serviceOption(McpSchema.McpRequestContext);
  return Option.exists(
    request,
    ({ clientInfo }) => clientInfo?.name === THREAD_CLI_MCP_CLIENT_NAME,
  );
});

const DETAIL_REFUSAL =
  /^Invalid parameters for tool 't3_(?:thread_read|thread_list|project_list)': Unknown arguments? (?:"[^"]+", )*"detail"(?:, "[^"]+")*\. Accepted arguments: /;

export const refusesResponseDetail = (message: string) => DETAIL_REFUSAL.test(message);
