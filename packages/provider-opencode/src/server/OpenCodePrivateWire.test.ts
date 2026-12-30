import { expect, it } from "vite-plus/test";

import {
  checkPrivateReply,
  checkPrivateRequest,
  openCode267ToolsJson,
  type PrivateWireResult,
} from "./OpenCodePrivateWire.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const done = "data: [DONE]\n\n";
const replyRefused = { ok: false, reason: "reply-refused" };
const requestRefused = { ok: false, reason: "request-refused" };
const model = "deepseek-v4.1-flash";
const pathArg = '{"path":"/workspace/src/example.ts"}';
const user = { role: "user", content: "Change the example." };
const titleSystem = {
  role: "system",
  content: "You name conversations so the user can find them later. Create a title.",
};

function request(overrides: Record<string, unknown> = {}) {
  return {
    model,
    messages: [{ role: "system", content: "Use the workspace." }, user],
    tools: JSON.parse(openCode267ToolsJson) as {
      type: string;
      function: {
        name: string;
        description: string;
        parameters: { additionalProperties: boolean };
      };
    }[],
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: 256_000,
    reasoning_effort: "low",
    ...overrides,
  };
}

function call(name = "read", args = pathArg, id = "call_1") {
  return { id, type: "function", function: { name, arguments: args } };
}

function assistant(...calls: ReturnType<typeof call>[]) {
  return { role: "assistant", content: null, tool_calls: calls, reasoning_content: "Inspect." };
}

function result(id = "call_1") {
  return { role: "tool", tool_call_id: id, content: "example" };
}

function history(name = "read", args = pathArg) {
  return { messages: [user, assistant(call(name, args)), result()] };
}

function frame(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function choice(delta: Record<string, unknown>, finish: string | null = null) {
  return { index: 0, delta, finish_reason: finish };
}

const envelope = { id: "chatcmpl-example", object: "chat.completion.chunk", created: 1, model };
const usage = { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 };
const usageFrame = frame({ ...envelope, choices: [], usage });

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  return frame({ ...envelope, choices: [choice(delta, finish)] });
}

const start = chunk({ role: "assistant" });
const finish = chunk({}, "stop");
const finishTools = chunk({}, "tool_calls");
const text = chunk({ content: "Done." });
const textReply = start + text + finish + done;

function piece(value: unknown) {
  return chunk({ tool_calls: [value] });
}

function wholeCall(name = "read", args = pathArg, index = 0, id = "call_1") {
  return { index, ...call(name, args, id) };
}

function toolReply(name = "read", args = pathArg) {
  return start + piece(wholeCall(name, args)) + finishTools + done;
}

function rebuilt(result: PrivateWireResult): string {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("Expected rebuilt wire bytes.");
  return decoder.decode(result.body);
}

function expectStable(check: (bytes: Uint8Array) => PrivateWireResult, input: string): string {
  const checked = check(encoder.encode(input));
  const canonical = rebuilt(checked);
  expect(check(encoder.encode(canonical))).toStrictEqual(checked);
  return canonical;
}

const requestBody = JSON.stringify(request());

it.each([
  ["duplicate", requestBody.replace('"stream":true', '"stream":true,"stream":true')],
  ["escaped duplicate", requestBody.replace('"stream":true', '"stream":true,"strea\\u006d":true')],
  [
    "nested duplicate",
    requestBody.replace('"include_usage":true', '"include_usage":true,"include_usage":true'),
  ],
  ["BOM", "\uFEFF" + requestBody],
  ["surrogate value", requestBody.replace("Change the example.", "\\ud800")],
  ["surrogate key", requestBody.replace('"role"', '"\\udc00"')],
  ["prototype key", requestBody.replace('"include_usage"', '"__pr\\u006fto__":{},"include_usage"')],
  ["trailing text", requestBody + "{}"],
  ["malformed string escape", requestBody.replace("Change the example.", "\\q")],
  ["trailing comma", requestBody.replace('"include_usage":true}', '"include_usage":true,}')],
  ["noncanonical number", requestBody.replace("256000", "256000.00000000000001")],
  ["negative zero", JSON.stringify(request(history("read", '{"path":".","offset":-0}')))],
  [
    "too deep",
    requestBody.replace(
      '"include_usage":true',
      '"include_usage":' + "[".repeat(33) + "0" + "]".repeat(33),
    ),
  ],
])("request rejects invalid JSON – %s", (_label, bad) => {
  expectStable(checkPrivateRequest, requestBody.replace('"stream"', '"strea\\u006d"'));
  expect(checkPrivateRequest(encoder.encode(bad))).toStrictEqual(requestRefused);
});

it.each([
  ["extra key", { extra: true }],
  ["missing key", { reasoning_effort: undefined }],
  ["wrong model", { model: "other" }],
  ["nonstreaming", { stream: false }],
  ["usage disabled", { stream_options: { include_usage: false } }],
  ["unknown stream option", { stream_options: { include_usage: true, extra: false } }],
  ["zero output tokens", { max_completion_tokens: 0 }],
  ["output token ceiling", { max_completion_tokens: 256_001 }],
  ["unknown effort", { reasoning_effort: "max" }],
  ["title", { messages: [titleSystem, user], tools: undefined, max_completion_tokens: undefined }],
  ["title with inference fields", { messages: [titleSystem, user] }],
  ["no tools", { tools: undefined }],
  ["empty messages", { messages: [] }],
  ["unknown role", { messages: [{ ...user, role: "developer" }] }],
  ["unknown message field", { messages: [{ ...user, name: "example" }] }],
  [
    "non-text content",
    { messages: [{ ...user, content: [{ type: "image_url", url: "example" }] }] },
  ],
  ["text part array", { messages: [{ ...user, content: [{ type: "text", text: "example" }] }] }],
  ["null user content", { messages: [{ ...user, content: null }] }],
  [
    "non-text assistant reasoning",
    { messages: [user, { ...assistant(call()), reasoning_content: [] }, result()] },
  ],
  ["assistant without text or calls", { messages: [user, { role: "assistant", content: null }] }],
  ["empty assistant calls", { messages: [user, assistant()] }],
  ["orphan result", { messages: [user, result()] }],
  ["wrong result ID", { messages: [user, assistant(call()), result("call_2")] }],
  ["duplicate result", { messages: [user, assistant(call()), result(), result()] }],
  ["duplicate call ID", { messages: [user, assistant(call(), call()), result()] }],
  ["result after other messages", { messages: [user, assistant(call()), user, result()] }],
  ["missing result", { messages: [user, assistant(call())] }],
  [
    "call with unexpected type",
    { messages: [user, { ...assistant(), tool_calls: [{ ...call(), type: "other" }] }, result()] },
  ],
  ["non-text tool result", { messages: [user, assistant(call()), { ...result(), content: [] }] }],
])("request rejects shape – %s", (_label, overrides) => {
  expectStable(checkPrivateRequest, JSON.stringify(request(history())));
  expect(checkPrivateRequest(encoder.encode(JSON.stringify(request(overrides))))).toStrictEqual(
    requestRefused,
  );
});

it.each([" ", "\n", "Instructions.\n\n"])("request refuses a title with prefix %j", (prefix) => {
  const messages = [{ ...titleSystem, content: prefix + titleSystem.content }, user];
  expect(checkPrivateRequest(encoder.encode(JSON.stringify(request({ messages }))))).toStrictEqual(
    requestRefused,
  );
});

it("keeps title text in user and tool messages", () => {
  const content = `Example: ${titleSystem.content}`;
  const messages = [{ ...user, content }, assistant(call()), { ...result(), content }];
  const input = JSON.stringify(request({ messages }));
  expect(expectStable(checkPrivateRequest, input)).toBe(input);
});

it.each(["changed", "schema changed", "reordered", "added", "missing"])(
  "request rejects a %s tool pin",
  (mutation) => {
    const good = request();
    expectStable(checkPrivateRequest, JSON.stringify(good));
    const bad = request();
    const first = bad.tools[0]!;
    switch (mutation) {
      case "changed":
        first.function.description += " Modified.";
        break;
      case "schema changed":
        first.function.parameters.additionalProperties = true;
        break;
      case "reordered":
        bad.tools.reverse();
        break;
      case "added":
        bad.tools.push({ ...first, function: { ...first.function, name: "bash" } });
        break;
      case "missing":
        bad.tools.pop();
        break;
    }
    expect(checkPrivateRequest(encoder.encode(JSON.stringify(bad)))).toStrictEqual(requestRefused);
  },
);

it.each([
  ["read", '{"limit":1,"offset":1,"p\\u0061th":"src/example.ts"}'],
  ["glob", '{"pattern":"**/*.ts","hidden":false,"limit":2}'],
  [
    "grep",
    '{"pattern":"example","path":"./src","include":"*.ts","literal":true,"caseSensitive":false,"limit":1}',
  ],
  [
    "edit",
    '{"path":"/workspace/src/example.ts","oldString":"before","newString":"after","replaceAll":false}',
  ],
])("both directions rebuild allowed %s arguments", (name, args) => {
  const requestOut = expectStable(
    checkPrivateRequest,
    JSON.stringify(request(history(name, args))),
  );
  const replyOut = expectStable(checkPrivateReply, toolReply(name, args));
  expect(JSON.parse(requestOut).messages[1].tool_calls[0].function.arguments).not.toContain(
    "\\u0061",
  );
  expect(replyOut).toContain(`"name":"${name}"`);
});

it.each([
  ["write", '{"path":"/workspace/example.ts","content":"after"}'],
  ["opencode_worktree_remove", '{"directory":"/workspace","force":false}'],
  ["bash", '{"command":"example"}'],
  ["mystery", pathArg],
])("both directions refuse the %s call", (name, args) => {
  expectStable(checkPrivateRequest, JSON.stringify(request(history())));
  expectStable(checkPrivateReply, toolReply());
  expect(
    checkPrivateRequest(encoder.encode(JSON.stringify(request(history(name, args))))),
  ).toStrictEqual(requestRefused);
  expect(checkPrivateReply(encoder.encode(toolReply(name, args)))).toStrictEqual(replyRefused);
});

it.each([
  ["duplicate", "read", '{"path":"example.ts","p\\u0061th":"example.ts"}'],
  ["trailing text", "read", pathArg + "{}"],
  ["array", "read", "[1]"],
  ["missing", "read", "{}"],
  ["unknown", "read", '{"path":".","extra":true}'],
  ["prototype key", "read", '{"path":".","__proto__":{}}'],
  ["unpaired surrogate", "read", '{"path":"\\ud800"}'],
  ["wrong path type", "read", '{"path":null}'],
  ["nonpositive limit", "read", '{"path":".","limit":0}'],
  ["wrong integer type", "glob", '{"pattern":"*","limit":"1"}'],
  ["fractional limit", "glob", '{"pattern":"*","limit":1.1}'],
  ["unsafe integer", "read", '{"path":".","offset":9007199254740992}'],
  ["wrong boolean type", "edit", '{"path":".","oldString":"x","newString":"y","replaceAll":1}'],
  ["pattern required", "glob", '{"path":"."}'],
  ["empty pattern", "grep", '{"pattern":""}'],
  ["edit fields required", "edit", '{"path":".","oldString":"one"}'],
  ["outside absolute", "read", '{"path":"/workspace-other/file"}'],
  ["absolute root", "read", '{"path":"/"}'],
  ["parent component", "read", '{"path":"/workspace/src/../file"}'],
  ["encoded parent component", "glob", '{"pattern":"*","path":"\\u002e\\u002e/file"}'],
  ["backslash", "grep", '{"pattern":"x","path":"src\\\\file"}'],
  ["control character", "read", '{"path":"src/\\u0000file"}'],
  ["home expansion", "read", '{"path":"~/file"}'],
  ["URL", "read", '{"path":"file:///workspace/src/file"}'],
  ["leading whitespace", "read", '{"path":" /workspace/src/file"}'],
])("both directions reject tool arguments – %s", (_label, name, args) => {
  expectStable(checkPrivateRequest, JSON.stringify(request(history())));
  expectStable(checkPrivateReply, toolReply());
  expect(
    checkPrivateRequest(encoder.encode(JSON.stringify(request(history(name, args))))),
  ).toStrictEqual(requestRefused);
  expect(checkPrivateReply(encoder.encode(toolReply(name, args)))).toStrictEqual(replyRefused);
});

function workspacePatterns(pattern: string) {
  return [
    ["glob", JSON.stringify({ pattern })],
    ["grep", JSON.stringify({ pattern: "../example: x|y", include: pattern })],
  ] as const;
}

it.each([
  "**/*.ts",
  "*.{ts,tsx}",
  "src/**/*.{test,spec}.ts",
  "{src,test/unit}/**",
  "./src/**",
  "/workspace/src/**",
  "/workspace",
  "!**/dist/**",
  ".github/**",
  "[a-z]*.md",
])("both directions keep workspace pattern %j", (pattern) => {
  for (const [name, args] of workspacePatterns(pattern)) {
    const input = JSON.stringify(request(history(name, args)));
    expect(expectStable(checkPrivateRequest, input)).toBe(input);
    const reply = toolReply(name, args);
    expect(expectStable(checkPrivateReply, reply)).toBe(reply);
  }
});

it.each([
  "",
  "!",
  " **/*.ts",
  "**/*.ts ",
  "! **/*.ts",
  "a\\..\\b",
  "src\\file",
  "src:example",
  "src|test",
  "a\u0000b",
  "*\u0000*",
  "a\u007fb",
  "a\u0085b",
  "a\u2028b",
  "a\u2029b",
  "../../outside/**/*",
  "../data/**/*",
  "../../**",
  "/proc/self/environ",
  "/data/**/*",
  "/etc/**",
  "!/etc/**",
  "/workspace-other/**",
  "~/.ssh/*",
  "!~/**",
  "{..,src}/**",
  "{..,src}/*.ts",
  "src/{../../etc,foo}/*",
  ".{.,a}/**",
  ".{,a}./**",
  "{x/.,b}./**",
  "{,a}/etc/**",
  "{src,{test,}}/**",
  "{src,{test,/other}}/**",
  "{src,{test,~other}}/**",
  "*{.ts,.tsx}",
  "[...slug]",
])("both directions refuse workspace pattern %j", (pattern) => {
  for (const [name, args] of workspacePatterns(pattern)) {
    expect
      .soft(
        checkPrivateRequest(encoder.encode(JSON.stringify(request(history(name, args))))),
        `${name} request`,
      )
      .toStrictEqual(requestRefused);
    expect
      .soft(checkPrivateReply(encoder.encode(toolReply(name, args))), `${name} reply`)
      .toStrictEqual(replyRefused);
  }
});

it.each([
  ["BOM", "\uFEFF" + textReply],
  ["event field", "event: other\n" + textReply],
  ["id field", "id: other\n" + textReply],
  ["retry field", "retry: 10\n" + textReply],
  ["non-SSE JSON", '{"error":{}}\n\n'],
  ["missing data space", textReply.replace("data: ", "data:")],
  ["bare carriage return", textReply.replaceAll("\n", "\r")],
  ["unusual break in a data line", textReply.replace("Done.", "Done.\u2028")],
  ["multiline event", start.slice(0, -1) + text + finish + done],
  ["cut-off reply", textReply.slice(0, -3)],
  ["unterminated event", textReply.slice(0, -1)],
  ["missing done", start + text + finish],
  ["extra blank line after done", textReply + "\n"],
  ["extra comment after done", textReply + ": keepalive\n"],
  ["duplicate done", textReply + done],
  ["duplicate JSON", start.replace('"index":0', '"index":0,"ind\\u0065x":0') + finish + done],
  ["prototype key", textReply.replace('"index":0', '"index":0,"__proto__":{}')],
  ["surrogate", textReply.replace("Done.", "\\ud800")],
  ["trailing JSON", textReply.replace("\n\n", "{}\n\n")],
  ["too deep", textReply.replace('"index":0', `"index":${"[".repeat(33)}0${"]".repeat(33)}`)],
  ["error object", frame({ choices: [choice({})], error: { message: "refuse" } }) + finish + done],
  ["unknown envelope field", frame({ choices: [choice({})], extra: "marker" }) + finish + done],
  ["wrong model", start.replace(model, "other") + finish + done],
  ["two choices", frame({ choices: [choice({}, "stop"), choice({}, "stop")] }) + done],
  ["wrong index", frame({ choices: [{ ...choice({}, "stop"), index: 1 }] }) + done],
  ["negative zero", textReply.replace('"index":0', '"index":-0')],
  [
    "unknown choice field",
    frame({ choices: [{ ...choice({}), extra: "marker" }] }) + finish + done,
  ],
  ["unknown delta field", start + chunk({ extra: "marker" }) + finish + done],
  ["refusal field", start + chunk({ refusal: null }) + finish + done],
  ["wrong role", chunk({ role: "user" }) + finish + done],
  ["repeated role", start + start + finish + done],
  ["non-text content", start + chunk({ content: [] }) + finish + done],
  ["non-text reasoning", start + chunk({ reasoning_content: 2 }) + finish + done],
  ["missing finish", start + text + done],
  ["wrong finish for tool call", start + piece(wholeCall()) + finish + done],
  ["wrong finish without calls", start + finishTools + done],
  ["length finish", start + chunk({}, "length") + done],
  ["filtered finish", start + chunk({}, "content_filter") + done],
  ["content after finish", start + finish + text + done],
  ["second finish", start + finish + finish + done],
  ["usage before finish", start + usageFrame + finish + done],
  ["duplicate usage", start + finish + usageFrame + usageFrame + done],
  [
    "malformed usage",
    start + finish + frame({ choices: [], usage: { ...usage, total_tokens: -1 } }) + done,
  ],
  ["nonfinal inline usage", frame({ choices: [choice({})], usage }) + finish + done],
])("reply rejects stream shape – %s", (_label, bad) => {
  expectStable(checkPrivateReply, textReply);
  expect(checkPrivateReply(encoder.encode(bad))).toStrictEqual(replyRefused);
});

it.each([
  [
    "split name",
    piece(wholeCall("re", "")) + piece({ index: 0, function: { name: "ad", arguments: pathArg } }),
  ],
  [
    "sent twice",
    piece(wholeCall("read", "")) +
      piece({ index: 0, function: { name: "read", arguments: pathArg } }),
  ],
  [
    "name appears late",
    piece({ ...wholeCall(), function: { arguments: "" } }) +
      piece({ index: 0, function: { name: "read", arguments: pathArg } }),
  ],
  ["missing ID", piece({ ...wholeCall(), id: undefined })],
  ["duplicate ID", piece(wholeCall()) + piece(wholeCall("read", pathArg, 1))],
  ["bad ID", piece(wholeCall("read", pathArg, 0, "bad\n"))],
  ["negative index", piece(wholeCall("read", pathArg, -1))],
  ["large index", piece(wholeCall("read", pathArg, 16))],
  ["fractional index", piece(wholeCall("read", pathArg, 0.5))],
  [
    "duplicate index in a frame",
    chunk({ tool_calls: [wholeCall(), wholeCall("read", pathArg, 0, "call_2")] }),
  ],
  ["unknown piece field", piece({ ...wholeCall(), extra: true })],
  ["unsupported call type", piece({ ...wholeCall(), type: "custom" })],
  ["missing arguments", piece({ ...wholeCall(), function: { name: "read" } })],
  ["non-string fragment", piece({ ...wholeCall(), function: { name: "read", arguments: [] } })],
])("reply refuses tool pieces – %s", (_label, pieces) => {
  expectStable(checkPrivateReply, toolReply());
  expect(checkPrivateReply(encoder.encode(start + pieces + finishTools + done))).toStrictEqual(
    replyRefused,
  );
});

it("rebuilds CRLF, escaped keys and whole calls, keeping text, usage and the end marker", () => {
  const half = pathArg.length >> 1;
  const beforeCalls =
    start + chunk({ reasoning_content: "Think.\u2028" }).replace("\u2028", "\\u2028") + text;
  const first = piece(wholeCall("read", pathArg.slice(0, half))).replace('"name"', '"na\\u006de"');
  const rest = piece({ index: 0, function: { arguments: pathArg.slice(half) } }).replace(
    envelope.id,
    "discarded-envelope-marker",
  );
  const second = piece(wholeCall("glob", '{"pattern":"*.ts"}', 1, "call_2"));
  const stream =
    ": discarded-marker\n\n" +
    beforeCalls +
    first +
    second +
    rest +
    finishTools +
    usageFrame +
    done;
  const canonical = expectStable(checkPrivateReply, stream.replaceAll("\n", "\r\n"));
  expect(canonical).toBe(
    beforeCalls + piece(wholeCall()) + second + finishTools + usageFrame + done,
  );
  expect(canonical).not.toContain("discarded-marker");
  expect(canonical).not.toContain("discarded-envelope-marker");
});

it("accepts empty choices for final usage and normalizes finish-inline usage", () => {
  const standard = start + text + finish + usageFrame + done;
  expect(expectStable(checkPrivateReply, standard)).toBe(standard);
  expect(
    expectStable(
      checkPrivateReply,
      start + text + frame({ ...envelope, choices: [choice({}, "stop")], usage }) + done,
    ),
  ).toBe(standard);
});

it("drops null usage and refuses false usage on a non-final frame", () => {
  const nonfinal = { ...envelope, choices: [choice({ content: "Done." })] };
  const withNull = start + frame({ ...nonfinal, usage: null }) + finish + done;
  const withFalse = start + frame({ ...nonfinal, usage: false }) + finish + done;
  expect(expectStable(checkPrivateReply, withNull)).toBe(textReply);
  expect(checkPrivateReply(encoder.encode(withFalse))).toStrictEqual(replyRefused);
});

it("refuses malformed UTF-8 in both directions", () => {
  for (const [check, input, content, failure] of [
    [checkPrivateRequest, requestBody, user.content, requestRefused],
    [checkPrivateReply, textReply, "Done.", replyRefused],
  ] as const) {
    expectStable(check, input);
    const bad = encoder.encode(input);
    bad[input.indexOf(content)] = 0xff;
    expect(check(bad)).toStrictEqual(failure);
  }
});

it("rebuilds checked request values and accepts independent object key order", () => {
  const input = request({
    ...history("read", '{ "limit":1, "p\\u0061th":"src/example.ts" }'),
    max_completion_tokens: 1,
    reasoning_effort: "high",
  });
  const reversed = Object.fromEntries(Object.entries(input).reverse());
  const expected = JSON.stringify(
    request({
      ...history("read", '{"path":"src/example.ts","limit":1}'),
      max_completion_tokens: 1,
      reasoning_effort: "high",
    }),
  );
  expect(expectStable(checkPrivateRequest, JSON.stringify(reversed, null, 2))).toBe(expected);
});

it("enforces the whole-body byte limit in both directions", () => {
  const limit = 4 * 1024 * 1024;
  const requestAtLimit = requestBody.padEnd(limit, " ");
  const replyAtLimit = ":" + "a".repeat(limit - textReply.length - 2) + "\n" + textReply;
  expectStable(checkPrivateRequest, requestAtLimit);
  expectStable(checkPrivateReply, replyAtLimit);
  expect(checkPrivateRequest(encoder.encode(requestAtLimit + " "))).toStrictEqual(requestRefused);
  expect(checkPrivateReply(encoder.encode(":" + replyAtLimit))).toStrictEqual(replyRefused);
});

it("enforces reply line and call index limits at and one over", () => {
  const atLimit = "\n".repeat(32_768 - 8) + textReply;
  expectStable(checkPrivateReply, atLimit);
  expect(checkPrivateReply(encoder.encode("\n" + atLimit))).toStrictEqual(replyRefused);
  const pieces = Array.from({ length: 16 }, (_, i) =>
    piece(wholeCall("read", pathArg, i, `call_${i}`)),
  ).join("");
  expectStable(checkPrivateReply, start + pieces + finishTools + done);
  expect(
    checkPrivateReply(
      encoder.encode(
        start + pieces + piece(wholeCall("read", pathArg, 16, "call_16")) + finishTools + done,
      ),
    ),
  ).toStrictEqual(replyRefused);
});

it("enforces UTF-8 argument size across fragments and in request history", () => {
  const empty = JSON.stringify({ path: ".", oldString: "", newString: "" });
  const build = (amount: number) =>
    empty.replace('"newString":""', `"newString":"${"é".repeat(amount)}"`);
  const atLimit = build((65_536 - empty.length) / 2);
  const oversized = atLimit + " ";
  expect(encoder.encode(atLimit)).toHaveLength(65_536);
  expect(encoder.encode(oversized)).toHaveLength(65_537);
  expectStable(checkPrivateRequest, JSON.stringify(request(history("edit", atLimit))));
  expectStable(checkPrivateReply, toolReply("edit", atLimit));
  expect(
    checkPrivateRequest(encoder.encode(JSON.stringify(request(history("edit", oversized))))),
  ).toStrictEqual(requestRefused);
  const streamed =
    start +
    piece(wholeCall("edit", oversized.slice(0, 1000))) +
    piece({ index: 0, function: { arguments: oversized.slice(1000) } }) +
    finishTools +
    done;
  expect(checkPrivateReply(encoder.encode(streamed))).toStrictEqual(replyRefused);
});
