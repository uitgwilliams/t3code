import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.t3_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

const advertisedOptions = (
  tool: Parameters<typeof advertisedJsonSchema>[0],
  path: ReadonlyArray<string>,
) => {
  let node: unknown = advertisedJsonSchema(tool);
  for (const key of path) {
    node =
      typeof node === "object" && node !== null && "properties" in node
        ? (node as { properties?: Record<string, unknown> }).properties?.[key]
        : undefined;
  }
  return node;
};

const optionObjectMap = {
  type: "object",
  additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
};

it("advertises target.options and modelSelection.options as an object map, not an array-or-object union", () => {
  const delegate = advertisedOptions(OrchestratorToolkit.tools.delegate_task, [
    "target",
    "options",
  ]);
  expect(delegate).toEqual({
    description:
      "Ids vary by provider; see `orchestrator_capabilities`. Given values override inherited. [] or {} clears.",
    ...optionObjectMap,
  });
  expect(delegate).not.toHaveProperty("anyOf");

  for (const tool of [
    ProjectToolkit.tools.t3_thread_launch,
    ThreadToolkit.tools.t3_thread_configure,
  ]) {
    const options = advertisedOptions(tool, ["modelSelection", "options"]);
    expect(options, tool.name).toMatchObject({ type: "object" });
    expect(options, tool.name).not.toHaveProperty("anyOf");
    expect(options, tool.name).not.toHaveProperty("items");
  }
});

it("flattens schedule_task webhook filter items even when branches share an enum tag", () => {
  const filters = advertisedOptions(OrchestratorToolkit.tools.schedule_task, [
    "schedule",
    "filters",
  ]) as { items?: Record<string, unknown> } | undefined;

  expect(filters?.items).toEqual({
    type: "object",
    properties: {
      op: { type: "string", enum: ["equals", "notEquals", "startsWith", "in", "exists"] },
      path: { type: "string" },
      value: {
        anyOf: [
          { type: "string" },
          {
            type: "array",
            items: {
              type: "string",
              description: "Non-empty, no commas or outer spaces.",
            },
            minItems: 1,
          },
        ],
      },
    },
    required: ["op", "path"],
    description:
      "Path e.g. headers.x-event/body.action ([] any). Strings; objects 'exists'; notEquals allows none. value: string, string[] ('in'), omit ('exists').",
  });
  expect(filters?.items).not.toHaveProperty("anyOf");
});

it("collapses same-type primitive unions in attachment schemas", () => {
  const upload = advertisedOptions(AttachmentToolkit.tools.t3_attachment_prepare_upload, [
    "upload",
  ]) as { properties?: Record<string, unknown> } | undefined;
  expect(upload?.properties?.mimeType).toEqual({ type: "string" });
  expect(upload?.properties?.sizeBytes).toEqual({
    type: "integer",
    minimum: 1,
    maximum: 52_428_800,
  });

  for (const tool of [
    ProjectToolkit.tools.t3_thread_launch,
    AttachmentToolkit.tools.t3_thread_send_attachments,
  ]) {
    const attachments = advertisedOptions(tool, ["attachments"]) as
      | { items?: { properties?: Record<string, unknown> } }
      | undefined;
    expect(attachments?.items?.properties?.sizeBytes, tool.name).toEqual({
      type: "integer",
      minimum: 0,
      maximum: 52_428_800,
    });
  }
});

it("advertises instanceId as a required string wherever an agent picks a model", () => {
  for (const [tool, key] of [
    [ProjectToolkit.tools.t3_thread_launch, "modelSelection"],
    [ThreadToolkit.tools.t3_thread_configure, "modelSelection"],
    [ProjectToolkit.tools.t3_project_create, "defaultModelSelection"],
    [ProjectToolkit.tools.t3_project_update, "defaultModelSelection"],
  ] as const) {
    const selection = advertisedOptions(tool, [key]);
    expect(selection, tool.name).toMatchObject({
      properties: { instanceId: { type: "string" }, model: { type: "string" } },
      required: ["instanceId", "model"],
    });
    expect(selection, tool.name).not.toHaveProperty("properties.provider");

    const fields: Record<string, Schema.Codec<unknown, unknown>> = tool.parametersSchema.fields;
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(fields[key]!));
    expect(decode({ provider: "codex", model: "gpt-6-astra" }), tool.name).toEqual({
      instanceId: "codex",
      model: "gpt-6-astra",
    });
  }
});

const ALL_TOOLKITS = [
  AttachmentToolkit,
  DeviceToolkit,
  EnvironmentToolkit,
  FeedbackToolkit,
  HtmlToolkit,
  IssuesToolkit,
  MessageToolkit,
  OrchestratorToolkit,
  PreviewToolkit,
  PreviewControlsToolkit,
  ProjectToolkit,
  PullRequestsToolkit,
  ThemeToolkit,
  ThreadToolkit,
  ToolSearchToolkit,
  WorkflowToolkit,
  WorktreeToolkit,
];

const FORBIDDEN_SCHEMA_KEYWORDS = new Set([
  "$ref",
  "$defs",
  "definitions",
  "oneOf",
  "allOf",
  "not",
  "const",
  "prefixItems",
]);

const PRIMITIVE_TYPES = new Set(["string", "integer", "number", "boolean"]);

it("keeps a tag optional when any branch accepts input without it", () => {
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      filter: Schema.Union([
        Schema.Struct({ op: Schema.optional(Schema.Literals(["a", "b"])), path: Schema.String }),
        Schema.Struct({ op: Schema.Literal("c"), path: Schema.String }),
      ]),
    }),
  });

  const filter = advertisedOptions(tool, ["filter"]) as { required?: ReadonlyArray<string> };
  expect(filter.required ?? []).not.toContain("op");
});

it("leaves primitive unions with disjoint ranges unmerged", () => {
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      size: Schema.Union([
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
        Schema.Int.check(Schema.isBetween({ minimum: 7, maximum: 9 })),
      ]),
    }),
  });

  expect(advertisedOptions(tool, ["size"])).toHaveProperty("anyOf");

  const fractional = Tool.make("example", {
    parameters: Schema.Struct({
      size: Schema.Union([
        Schema.Int.check(Schema.isBetween({ minimum: 0.8, maximum: 1.8 })),
        Schema.Int.check(Schema.isBetween({ minimum: 2.1, maximum: 3.1 })),
      ]),
    }),
  });
  expect(advertisedOptions(fractional, ["size"])).toHaveProperty("anyOf");
});

it("advertises Antigravity-compatible input schemas for every T3 MCP tool", () => {
  const issues: Array<string> = [];
  const inspect = (toolName: string, node: unknown, loc: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => inspect(toolName, item, `${loc}[${index}]`));
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const record = node as Record<string, unknown>;
    if (record.type === "array") {
      const items = record.items;
      if (
        typeof items !== "object" ||
        items === null ||
        Array.isArray(items) ||
        typeof (items as Record<string, unknown>).type !== "string" ||
        ((items as Record<string, unknown>).type as string).length === 0
      ) {
        issues.push(`${toolName} ${loc}.items lacks a string type`);
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if (FORBIDDEN_SCHEMA_KEYWORDS.has(key)) {
        issues.push(`${toolName} ${loc}.${key} is forbidden`);
      }
      if (key === "type" && Array.isArray(value)) {
        issues.push(`${toolName} ${loc}.type must not be an array`);
      }
      if (
        key === "enum" &&
        Array.isArray(value) &&
        value.some((item) => typeof item !== "string")
      ) {
        issues.push(`${toolName} ${loc}.enum contains non-string values`);
      }
      if (key === "anyOf" && Array.isArray(value) && value.length >= 2) {
        const types = value.map((branch) =>
          typeof branch === "object" && branch !== null
            ? (branch as Record<string, unknown>).type
            : undefined,
        );
        if (
          typeof types[0] === "string" &&
          PRIMITIVE_TYPES.has(types[0]) &&
          types.every((type) => type === types[0])
        ) {
          issues.push(`${toolName} ${loc}.anyOf has uncollapsed same-type '${types[0]}' branches`);
        }
      }
      inspect(toolName, value, `${loc}.${key}`);
    }
  };

  for (const toolkit of ALL_TOOLKITS) {
    for (const tool of Object.values(toolkit.tools)) {
      inspect(tool.name, advertisedJsonSchema(tool), "inputSchema");
    }
  }

  expect(issues).toEqual([]);
});

it("advertises null for t3_queue beforeRunId, which moves a queued message to the end", () => {
  const schema = advertisedJsonSchema(ThreadToolkit.tools.t3_queue) as {
    properties: Record<string, unknown>;
  };
  expect(schema.properties.beforeRunId).toEqual({
    anyOf: [{ type: "string" }, { type: "null" }],
  });
});

it("advertises null for the nested model selection ids t3_thread_import accepts as null", () => {
  expect(
    advertisedOptions(ProjectToolkit.tools.t3_thread_import, ["modelSelection"]),
  ).toMatchObject({
    properties: {
      provider: { anyOf: [{ type: "string" }, { type: "null" }] },
      instanceId: { anyOf: [{ type: "string" }, { type: "null" }] },
      model: { type: "string" },
    },
    required: ["model"],
  });
});
