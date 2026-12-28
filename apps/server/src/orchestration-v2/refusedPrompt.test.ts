import { expect, it } from "vite-plus/test";
import { isRefusedPromptNotice } from "./refusedPrompt.ts";

const heading = "UserPromptSubmit operation blocked by hook:";
const marker = "[uit-held:v1] This message was not sent.";

it.each([
  ["system_notice", `${heading}\n${marker}`, true],
  ["system_notice", `${heading}\r\n${marker}\r\nMore detail`, true],
  ["system_notice", `${heading}\n${marker} Extra text`, false],
  ["system_notice", `${heading} \n${marker}`, false],
  ["system_notice", `${heading}\n\n${marker}`, false],
  ["user_message", `${heading}\n${marker}`, false],
] as const)(
  "recognizes the exact refusal in %s with content %j as %s",
  (type, message, expected) => {
    expect(isRefusedPromptNotice({ type, message })).toBe(expected);
  },
);
