export type PrivateWireResult =
  | { readonly ok: true; readonly body: Uint8Array }
  | { readonly ok: false; readonly reason: "request-refused" | "reply-refused" };

const MODEL = "deepseek-v4.1-flash";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ARGUMENT_BYTES = 64 * 1024;
const MAX_REPLY_LINES = 32_768;
const MAX_TOOL_CALLS = 16;
const MAX_JSON_DEPTH = 32;
const MAX_OUTPUT_TOKENS = 256_000;
const TITLE_PREFIX = "You name conversations so the user can find them later";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// OpenCode 2.6.7 advertises all six entries even though only four can be called.
const PINNED_TOOLS = [
  {
    type: "function",
    function: {
      name: "edit",
      description:
        "Edit the contents of a file by finding and replacing exact text. When editing text from Read output, preserve the exact indentation (tabs or spaces) and omit the line-number prefix, such as `1: `. Never include the prefix in oldString or newString. Write line breaks as \\n; the file's existing CRLF or LF line endings are matched and preserved. To change line endings themselves, make oldString and newString differ only in \\r; that edit applies to the exact bytes. If there is no exact match, the edit retries while ignoring typographic quote, dash, and space variants, then trailing whitespace on each line. The edit fails if oldString is not found. By default, oldString must identify a UNIQUE location. Multiple matches FAIL unless replaceAll is true. Add more surrounding context to disambiguate, or set replaceAll to true to replace every occurrence. Use replaceAll when the change should apply to every occurrence, such as renaming a variable.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "File to edit",
          },
          oldString: {
            type: "string",
            description: "Exact text to find and replace",
          },
          newString: {
            type: "string",
            description: "Text to replace oldString with (must differ from oldString)",
          },
          replaceAll: {
            type: "boolean",
            description:
              "Whether to replace every occurrence of oldString. When false, oldString must match exactly once. Defaults to false.",
          },
        },
        required: ["path", "oldString", "newString"],
        additionalProperties: false,
      },
      strict: false,
    },
  },
  {
    type: "function",
    function: {
      name: "glob",
      description: 'Search file paths using a glob pattern (examples: "**/*.ts", "src/**/*.tsx").',
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Glob pattern to match files against",
          },
          path: {
            type: "string",
            description: "Directory to search. Defaults to the current working directory.",
          },
          hidden: {
            type: "boolean",
            description: "Include hidden files and directories (default: false).",
          },
          limit: {
            type: "integer",
            exclusiveMinimum: 0,
            description: "Maximum number of matching files to return (default: 100)",
          },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
      strict: false,
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description:
        "Search file contents using ripgrep's regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow searches with `path` or `include`. Returns matching file paths, line numbers, and line previews.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            minLength: 1,
            description: "Regular expression or literal text to match in file contents.",
          },
          path: {
            type: "string",
            description: "File or directory to search. Defaults to the current working directory.",
          },
          include: {
            type: "string",
            description: 'Glob pattern to filter files (for example, "*.js" or "*.{ts,tsx}")',
          },
          literal: {
            type: "boolean",
            description:
              "Treat `pattern` as exact text instead of a regular expression (default: false). When true, alternation (`|`) and other regex operators are matched literally; omit `literal` for regex searches.",
          },
          caseSensitive: {
            type: "boolean",
            description: "Use case-sensitive matching (default: true).",
          },
          limit: {
            type: "integer",
            exclusiveMinimum: 0,
            description: "Maximum number of matching lines to return (default: 100)",
          },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
      strict: false,
    },
  },
  {
    type: "function",
    function: {
      name: "opencode_worktree_remove",
      description:
        "Remove a worktree. The repository location selects configuration; directory identifies the worktree to remove.",
      parameters: {
        type: "object",
        properties: {
          directory: {
            type: "string",
            minLength: 1,
            description: "Absolute path of the worktree to remove.",
          },
          force: {
            type: "boolean",
            description:
              "Discard modified and untracked files. Only set this when the user has confirmed forced removal.",
          },
        },
        required: ["directory"],
        additionalProperties: false,
      },
      strict: false,
    },
  },
  {
    type: "function",
    function: {
      name: "read",
      description:
        "Read the contents of a file or directory. Supports text files, images, and PDFs. Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line. Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "File or directory to read",
          },
          offset: {
            type: "integer",
            description: "The line or directory entry to start reading from (1-based)",
          },
          limit: {
            type: "integer",
            exclusiveMinimum: 0,
            description:
              "The maximum number of lines or directory entries to read (defaults to and capped at 2000)",
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
      strict: false,
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description:
        "Writes a file to the local filesystem, overwriting if one exists.\n\nMissing parent directories are created automatically.\n\nUse this tool to create new files or overwrite existing files. For partial changes, use the edit tool instead.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Path to the file to write to",
          },
          content: {
            type: "string",
            description: "Content to write to the file",
          },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
      strict: false,
    },
  },
] as const;

export const openCode267ToolsJson = JSON.stringify(PINNED_TOOLS);

type JsonObject = Record<string, unknown>;

function requireWire(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid private wire message.");
}

function decode(bytes: Uint8Array): string {
  requireWire(bytes.byteLength <= MAX_BODY_BYTES);
  const text = decoder.decode(bytes);
  requireWire(!text.startsWith("\uFEFF"));
  return text;
}

function encode(text: string): Uint8Array {
  const bytes = encoder.encode(text);
  requireWire(bytes.byteLength <= MAX_BODY_BYTES);
  return bytes;
}

function object(value: unknown): JsonObject {
  requireWire(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as JsonObject;
}

function keys(value: JsonObject, required: readonly string[], optional: readonly string[] = []) {
  requireWire(
    required.every((key) => Object.hasOwn(value, key)) &&
      Object.keys(value).every((key) => required.includes(key) || optional.includes(key)),
  );
}

// Check decoded keys before inserting them. JSON.parse alone would silently keep the last one.
function parseJson(input: string): unknown {
  const whitespace = /[\x20\t\r\n]*/y;
  const primitive = /(?:true|false|null|0|-?[1-9][0-9]*)/y;
  const stringDelimiter = /["\\\x00-\x1f]/g;
  let offset = 0;

  function skipWhitespace() {
    whitespace.lastIndex = offset;
    whitespace.exec(input);
    offset = whitespace.lastIndex;
  }

  function consume(character: string): boolean {
    skipWhitespace();
    if (input[offset] !== character) return false;
    offset++;
    return true;
  }

  function string(): string {
    const start = offset++;
    stringDelimiter.lastIndex = offset;
    for (;;) {
      const match = stringDelimiter.exec(input);
      requireWire(match);
      if (match[0] === '"') {
        offset = stringDelimiter.lastIndex;
        const value = JSON.parse(input.slice(start, offset)) as string;
        requireWire(value.isWellFormed());
        return value;
      }
      requireWire(match[0] === "\\");
      stringDelimiter.lastIndex++;
    }
  }

  function value(depth: number): unknown {
    requireWire(depth <= MAX_JSON_DEPTH);
    skipWhitespace();
    if (input[offset] === '"') return string();
    if (consume("{")) {
      const entries = Object.create(null) as JsonObject;
      if (!consume("}")) {
        do {
          skipWhitespace();
          requireWire(input[offset] === '"');
          const key = string();
          requireWire(key !== "__proto__" && !Object.hasOwn(entries, key) && consume(":"));
          entries[key] = value(depth + 1);
        } while (consume(","));
        requireWire(consume("}"));
      }
      return entries;
    }
    if (consume("[")) {
      const items: unknown[] = [];
      if (!consume("]")) {
        do items.push(value(depth + 1));
        while (consume(","));
        requireWire(consume("]"));
      }
      return items;
    }
    primitive.lastIndex = offset;
    const token = primitive.exec(input)?.[0];
    requireWire(token);
    offset = primitive.lastIndex;
    const parsed: unknown = JSON.parse(token);
    requireWire(typeof parsed !== "number" || Number.isSafeInteger(parsed));
    return parsed;
  }

  const parsed = value(0);
  skipWhitespace();
  requireWire(offset === input.length);
  return parsed;
}

function string(value: unknown): string {
  requireWire(typeof value === "string");
  return value;
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  requireWire(
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max,
  );
  return value;
}

function equalJson(value: unknown, pin: unknown): boolean {
  if (Array.isArray(pin)) {
    return (
      Array.isArray(value) &&
      value.length === pin.length &&
      pin.every((item, index) => equalJson(value[index], item))
    );
  }
  if (pin !== null && typeof pin === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const entries = Object.entries(pin);
    const candidate = value as JsonObject;
    return (
      Object.keys(candidate).length === entries.length &&
      entries.every(
        ([key, item]) => Object.hasOwn(candidate, key) && equalJson(candidate[key], item),
      )
    );
  }
  return value === pin;
}

const ALLOWED_TOOLS = new Map(
  PINNED_TOOLS.filter(
    ({ function: { name } }) =>
      name === "edit" || name === "glob" || name === "grep" || name === "read",
  ).map(({ function: { name, parameters } }): [string, typeof parameters] => [name, parameters]),
);

function workspacePath(value: unknown): string {
  const path = string(value);
  requireWire(path.length > 0 && path.trim() === path && !path.startsWith("~"));
  requireWire(
    !/[\\:\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(path) && !path.split("/").includes(".."),
  );
  requireWire(!path.startsWith("/") || path === "/workspace" || path.startsWith("/workspace/"));
  return path;
}

function checkWorkspacePattern(value: string): void {
  const pattern = value.startsWith("!") ? value.slice(1) : value;
  requireWire(pattern.length > 0 && pattern.trim() === pattern && !pattern.startsWith("~"));
  requireWire(
    !pattern.startsWith("/") || pattern === "/workspace" || pattern.startsWith("/workspace/"),
  );
  requireWire(!/[\\:|\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(pattern));
  // Refuse ambiguous brace alternatives and dot pairs, even in otherwise harmless patterns.
  requireWire(!pattern.includes("..") && !/[{,][./~,}]|\.[,}]/u.test(pattern));
}

function toolName(value: unknown): string {
  const name = string(value);
  requireWire(ALLOWED_TOOLS.has(name));
  return name;
}

function toolId(value: unknown): string {
  const id = string(value);
  requireWire(/^[A-Za-z0-9_-]{1,128}$/.test(id));
  return id;
}

function toolArguments(name: string, source: string): string {
  requireWire(encoder.encode(source).byteLength <= MAX_ARGUMENT_BYTES);
  const schema = ALLOWED_TOOLS.get(name);
  requireWire(schema);
  const args = object(parseJson(source));
  keys(args, schema.required, Object.keys(schema.properties));
  const checked: JsonObject = {};
  for (const [key, spec] of Object.entries(schema.properties)) {
    if (!Object.hasOwn(args, key)) continue;
    const value = args[key];
    switch (spec.type) {
      case "string": {
        const text = key === "path" ? workspacePath(value) : string(value);
        if ((name === "glob" && key === "pattern") || (name === "grep" && key === "include")) {
          checkWorkspacePattern(text);
        }
        requireWire(!("minLength" in spec) || text.length >= spec.minLength);
        checked[key] = text;
        break;
      }
      case "integer":
        checked[key] = integer(
          value,
          "exclusiveMinimum" in spec ? spec.exclusiveMinimum + 1 : Number.MIN_SAFE_INTEGER,
        );
        break;
      case "boolean":
        requireWire(typeof value === "boolean");
        checked[key] = value;
        break;
    }
  }
  const rebuilt = JSON.stringify(checked);
  requireWire(encoder.encode(rebuilt).byteLength <= MAX_ARGUMENT_BYTES);
  return rebuilt;
}

function requestMessages(value: unknown) {
  requireWire(Array.isArray(value) && value.length > 0);
  const pending = new Set<string>();
  const seen = new Set<string>();

  const messages = value.map((entry: unknown) => {
    const message = object(entry);
    const role = message.role;
    if (role === "tool") {
      keys(message, ["role", "content", "tool_call_id"]);
      const id = toolId(message.tool_call_id);
      requireWire(pending.delete(id));
      return { role, tool_call_id: id, content: string(message.content) };
    }

    requireWire(pending.size === 0);
    if (role === "user" || role === "system") {
      keys(message, ["role", "content"]);
      const content = string(message.content);
      requireWire(role !== "system" || !content.includes(TITLE_PREFIX));
      return { role, content };
    }

    requireWire(role === "assistant");
    keys(message, ["role", "content"], ["tool_calls", "reasoning_content"]);
    const reasoning = message.reasoning_content;
    const content = message.content === null ? null : string(message.content);
    const calls = message.tool_calls;
    requireWire(calls !== undefined || content !== null);
    if (calls !== undefined) {
      requireWire(Array.isArray(calls) && calls.length > 0 && calls.length <= MAX_TOOL_CALLS);
    }
    const toolCalls = calls?.map((entry: unknown) => {
      const call = object(entry);
      keys(call, ["id", "type", "function"]);
      requireWire(call.type === "function");
      const id = toolId(call.id);
      requireWire(!seen.has(id));
      seen.add(id);
      pending.add(id);
      const fn = object(call.function);
      keys(fn, ["name", "arguments"]);
      const name = toolName(fn.name);
      return {
        id,
        type: "function",
        function: { name, arguments: toolArguments(name, string(fn.arguments)) },
      };
    });

    return {
      role,
      content,
      ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
      ...(reasoning === undefined ? {} : { reasoning_content: string(reasoning) }),
    };
  });

  requireWire(pending.size === 0);
  return messages;
}

export function checkPrivateRequest(bytes: Uint8Array): PrivateWireResult {
  try {
    const body = object(parseJson(decode(bytes)));
    keys(body, [
      "model",
      "messages",
      "tools",
      "stream",
      "stream_options",
      "max_completion_tokens",
      "reasoning_effort",
    ]);
    const options = object(body.stream_options);
    keys(options, ["include_usage"]);
    requireWire(body.model === MODEL && body.stream === true && options.include_usage === true);
    requireWire(equalJson(body.tools, PINNED_TOOLS));
    const effort = body.reasoning_effort;
    requireWire(effort === "low" || effort === "medium" || effort === "high");
    const maxTokens = integer(body.max_completion_tokens, 1, MAX_OUTPUT_TOKENS);
    const messages = requestMessages(body.messages);
    return {
      ok: true,
      body: encode(
        JSON.stringify({
          model: MODEL,
          messages,
          tools: PINNED_TOOLS,
          stream: true,
          stream_options: { include_usage: true },
          max_completion_tokens: maxTokens,
          reasoning_effort: effort,
        }),
      ),
    };
  } catch {
    return { ok: false, reason: "request-refused" };
  }
}

function replyEnvelope(chunk: JsonObject) {
  const envelope: JsonObject = {};
  if (Object.hasOwn(chunk, "id")) envelope.id = toolId(chunk.id);
  if (Object.hasOwn(chunk, "object")) {
    requireWire(chunk.object === "chat.completion.chunk");
    envelope.object = chunk.object;
  }
  if (Object.hasOwn(chunk, "created")) envelope.created = integer(chunk.created, 0);
  if (Object.hasOwn(chunk, "model")) {
    requireWire(chunk.model === MODEL);
    envelope.model = MODEL;
  }
  return envelope;
}

function replyUsage(value: unknown) {
  const usage = object(value);
  keys(usage, ["prompt_tokens", "completion_tokens", "total_tokens"]);
  return {
    prompt_tokens: integer(usage.prompt_tokens, 0),
    completion_tokens: integer(usage.completion_tokens, 0),
    total_tokens: integer(usage.total_tokens, 0),
  };
}

type WholeCall = {
  index: number;
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type CallBuffer = {
  call: WholeCall;
  fragments: string[];
  bytes: number;
};

function replyToolPieces(
  value: unknown,
  calls: Map<number, CallBuffer>,
  ids: Set<string>,
): WholeCall[] {
  requireWire(Array.isArray(value) && value.length > 0 && value.length <= MAX_TOOL_CALLS);
  const started: WholeCall[] = [];
  const indexes = new Set<number>();
  for (const entry of value) {
    const piece = object(entry);
    const index = integer(piece.index, 0, MAX_TOOL_CALLS - 1);
    requireWire(!indexes.has(index));
    indexes.add(index);
    const fn = object(piece.function);
    let buffer = calls.get(index);
    if (buffer === undefined) {
      keys(piece, ["index", "id", "type", "function"]);
      keys(fn, ["name"], ["arguments"]);
      const id = toolId(piece.id);
      requireWire(piece.type === "function" && !ids.has(id));
      const name = toolName(fn.name);
      const call = { index, id, type: "function" as const, function: { name, arguments: "" } };
      buffer = { call, fragments: [], bytes: 0 };
      ids.add(id);
      calls.set(index, buffer);
      started.push(call);
    } else {
      keys(piece, ["index", "function"]);
      keys(fn, ["arguments"]);
    }
    if (Object.hasOwn(fn, "arguments")) {
      const fragment = string(fn.arguments);
      buffer.bytes += encoder.encode(fragment).byteLength;
      requireWire(buffer.bytes <= MAX_ARGUMENT_BYTES);
      buffer.fragments.push(fragment);
    }
  }
  return started;
}

function* eventData(text: string): Generator<string> {
  let inEvent = false;
  let lines = 0;
  for (let start = 0; start < text.length;) {
    const end = text.indexOf("\n", start);
    requireWire(end >= 0 && ++lines <= MAX_REPLY_LINES);
    const line = text.slice(start, text[end - 1] === "\r" ? end - 1 : end);
    start = end + 1;
    requireWire(!/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/u.test(line));
    if (line === "") {
      inEvent = false;
      continue;
    }
    if (line.startsWith(":")) continue;
    requireWire(!inEvent && line.startsWith("data: "));
    const data = line.slice(6);
    if (data === "[DONE]") {
      const endEvent = text.slice(start);
      requireWire(lines < MAX_REPLY_LINES && (endEvent === "\n" || endEvent === "\r\n"));
      return;
    }
    inEvent = true;
    yield data;
  }
  requireWire(false);
}

function sseEvent(chunk: unknown): string {
  const json = JSON.stringify(chunk).replaceAll(
    /[\u007f-\u009f\u2028\u2029]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `data: ${json}\n\n`;
}

export function checkPrivateReply(bytes: Uint8Array): PrivateWireResult {
  try {
    const chunks: JsonObject[] = [];
    const calls = new Map<number, CallBuffer>();
    const ids = new Set<string>();
    let roleSeen = false;
    let finished = false;
    let usageSeen = false;
    for (const data of eventData(decode(bytes))) {
      const chunk = object(parseJson(data));
      keys(chunk, ["choices"], ["id", "object", "created", "model", "usage"]);
      const envelope = replyEnvelope(chunk);
      const choices = chunk.choices;
      requireWire(Array.isArray(choices));
      const usage = chunk.usage;
      if (choices.length === 0) {
        requireWire(finished && !usageSeen);
        chunks.push({ ...envelope, choices: [], usage: replyUsage(usage) });
        usageSeen = true;
        continue;
      }

      requireWire(!finished && choices.length === 1);
      const choice = object(choices[0]);
      keys(choice, ["index", "delta", "finish_reason"]);
      requireWire(choice.index === 0);
      const delta = object(choice.delta);
      keys(delta, [], ["role", "reasoning_content", "content", "tool_calls"]);
      const checked: JsonObject = {};
      if (Object.hasOwn(delta, "role")) {
        requireWire(!roleSeen && delta.role === "assistant");
        checked.role = "assistant";
        roleSeen = true;
      }
      for (const key of ["reasoning_content", "content"]) {
        if (Object.hasOwn(delta, key))
          checked[key] = delta[key] === null ? null : string(delta[key]);
      }
      if (Object.hasOwn(delta, "tool_calls")) {
        const started = replyToolPieces(delta.tool_calls, calls, ids);
        if (started.length > 0) checked.tool_calls = started;
      }

      const finish = choice.finish_reason;
      requireWire(finish === null || finish === "stop" || finish === "tool_calls");
      if (finish !== null) {
        const hasCalls = calls.size > 0;
        requireWire((finish === "tool_calls") === hasCalls);
        finished = true;
      }
      // A continuation-only frame is represented by its fully checked call at the first piece.
      if (Object.keys(checked).length > 0 || !Object.hasOwn(delta, "tool_calls") || finished) {
        chunks.push({
          ...envelope,
          choices: [{ index: 0, delta: checked, finish_reason: finish }],
        });
      }
      if (usage !== undefined && usage !== null) {
        requireWire(finished);
        chunks.push({ ...envelope, choices: [], usage: replyUsage(usage) });
        usageSeen = true;
      }
    }

    requireWire(finished && (chunks.length + 1) * 2 <= MAX_REPLY_LINES);
    for (const { call, fragments } of calls.values()) {
      call.function.arguments = toolArguments(call.function.name, fragments.join(""));
    }
    return { ok: true, body: encode(chunks.map(sseEvent).join("") + "data: [DONE]\n\n") };
  } catch {
    return { ok: false, reason: "reply-refused" };
  }
}
