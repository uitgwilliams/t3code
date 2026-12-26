import * as Predicate from "effect/Predicate";
import * as SchemaAST from "effect/SchemaAST";
import * as Tool from "effect/ai/Tool";

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      /** On an optional tool parameter: `null` means something other than omitting it, so advertise it. */
      readonly advertiseNull?: boolean | undefined;
    }
  }
}

type Json = unknown;
type JsonObject = { [key: string]: Json };

const isNullSchema = (value: Json) =>
  Predicate.isObject(value) && value.type === "null" && Object.keys(value).length === 1;

const isBareAnyOf = (value: Json): value is { anyOf: Array<Json> } =>
  Predicate.isObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;

// A `Schema.fromJsonString` fallback. Advertised beside object shapes, it invites stringified input.
const isJsonStringSchema = (value: Json) =>
  Predicate.isObject(value) &&
  value.type === "string" &&
  value.contentMediaType === "application/json";

const SAFE_INTEGER_BOUNDS: Record<string, number> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

// Gemini rejects function declarations whose enums hold anything but strings.
const isNonStringEnum = (key: string, value: Json) =>
  key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string");

const tagValues = (branch: JsonObject, key: string): ReadonlyArray<string> | undefined => {
  const property = Predicate.isObject(branch.properties) ? branch.properties[key] : undefined;
  if (
    !Predicate.isObject(property) ||
    property.type !== "string" ||
    !Array.isArray(property.enum) ||
    property.enum.length === 0
  ) {
    return undefined;
  }
  return property.enum.every((item): item is string => typeof item === "string")
    ? property.enum
    : undefined;
};

// Merging disjoint ranges into one min..max would advertise values the server rejects.
const rangesConnect = (
  objects: ReadonlyArray<JsonObject>,
  minKey: string,
  maxKey: string,
  step: number,
): boolean => {
  const ranges = objects
    .map((object) => ({
      min: typeof object[minKey] === "number" ? object[minKey] : -Infinity,
      max: typeof object[maxKey] === "number" ? object[maxKey] : Infinity,
    }))
    // Integer bounds may be fractional; compare the whole numbers each range actually admits.
    .map(({ min, max }) =>
      step === 1 ? { min: Math.ceil(min), max: Math.floor(max) } : { min, max },
    )
    .toSorted((a, b) => a.min - b.min);
  let reach = -Infinity;
  for (const [index, range] of ranges.entries()) {
    if (index > 0 && range.min > reach + step) return false;
    reach = Math.max(reach, range.max);
  }
  return true;
};

const PRIMITIVE_ALLOWED_KEYS: Record<string, ReadonlySet<string>> = {
  string: new Set(["type", "description", "enum", "minLength", "maxLength"]),
  integer: new Set(["type", "description", "minimum", "maximum"]),
  number: new Set(["type", "description", "minimum", "maximum"]),
  boolean: new Set(["type", "description"]),
};

const mergeNumericBound = (
  objects: ReadonlyArray<JsonObject>,
  key: string,
  combine: (...values: ReadonlyArray<number>) => number,
): number | undefined => {
  const values = objects.map((object) => object[key]);
  return values.every((value): value is number => typeof value === "number")
    ? combine(...values)
    : undefined;
};

/** Collapse same-type primitive `anyOf` branches so OpenAPI/Gemini converters keep the field type. */
const mergeSameTypePrimitives = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter((branch): branch is JsonObject => Predicate.isObject(branch));
  if (objects.length !== branches.length) return undefined;
  const type = objects[0]?.type;
  if (typeof type !== "string") return undefined;
  const allowed = PRIMITIVE_ALLOWED_KEYS[type];
  if (
    allowed === undefined ||
    !objects.every(
      (object) => object.type === type && Object.keys(object).every((key) => allowed.has(key)),
    )
  ) {
    return undefined;
  }
  const merged: JsonObject = { type };
  const description = objects[0]?.description;
  if (
    typeof description === "string" &&
    objects.every((object) => object.description === description)
  ) {
    merged.description = description;
  }
  if (type === "string") {
    if (
      objects.some(
        (object) =>
          object.enum !== undefined &&
          (!Array.isArray(object.enum) || !object.enum.every((item) => typeof item === "string")),
      )
    ) {
      return undefined;
    }
    if (objects.every((object) => Array.isArray(object.enum))) {
      merged.enum = [...new Set(objects.flatMap((object) => object.enum as Array<string>))];
    }
    if (!rangesConnect(objects, "minLength", "maxLength", 1)) return undefined;
    const minLength = mergeNumericBound(objects, "minLength", Math.min);
    if (minLength !== undefined) merged.minLength = minLength;
    const maxLength = mergeNumericBound(objects, "maxLength", Math.max);
    if (maxLength !== undefined) merged.maxLength = maxLength;
  } else if (type === "integer" || type === "number") {
    if (!rangesConnect(objects, "minimum", "maximum", type === "integer" ? 1 : 0)) {
      return undefined;
    }
    const minimum = mergeNumericBound(objects, "minimum", Math.min);
    if (minimum !== undefined) merged.minimum = minimum;
    const maximum = mergeNumericBound(objects, "maximum", Math.max);
    if (maximum !== undefined) merged.maximum = maximum;
  }
  return merged;
};

/** One object for a tagged union of objects: each property once, the tag listing every value. */
const mergeTaggedObjects = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (branch): branch is JsonObject & { properties: JsonObject } =>
      Predicate.isObject(branch) &&
      branch.type === "object" &&
      Predicate.isObject(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;
  const tag = Object.keys(objects[0]!.properties).find((key) => {
    if (
      !objects.some((object) => Array.isArray(object.required) && object.required.includes(key))
    ) {
      return false;
    }
    const groups = objects.map((object) => tagValues(object, key));
    if (groups.some((group) => group === undefined)) return false;
    const all = groups.flat();
    return new Set(all).size === all.length;
  });
  if (tag === undefined) return undefined;
  const properties: JsonObject = {
    [tag]: { type: "string", enum: objects.flatMap((object) => tagValues(object, tag)!) },
  };
  for (const object of objects) {
    for (const [name, property] of Object.entries(object.properties)) {
      if (name === tag) continue;
      const seen = properties[name];
      if (seen === undefined) properties[name] = property;
      else if (JSON.stringify(seen) !== JSON.stringify(property)) {
        const options = Predicate.isObject(seen) && isBareAnyOf(seen) ? seen.anyOf : [seen];
        if (!options.some((option) => JSON.stringify(option) === JSON.stringify(property)))
          properties[name] = { anyOf: [...options, property] };
      }
    }
  }
  for (const [name, property] of Object.entries(properties)) {
    if (name !== tag && isBareAnyOf(property)) {
      properties[name] = mergeSameTypePrimitives(property.anyOf) ?? property;
    }
  }
  const [first = [], ...others] = objects.map((object) =>
    Array.isArray(object.required) ? object.required : [],
  );
  const requiredByAll = first.filter(
    (name) => name !== tag && others.every((required) => required.includes(name)),
  );
  const tagRequiredByAll = objects.every(
    (object) => Array.isArray(object.required) && object.required.includes(tag),
  );
  return {
    type: "object",
    properties,
    required: tagRequiredByAll ? [tag, ...requiredByAll] : requiredByAll,
  };
};

const isObjectMap = (branch: Json): branch is JsonObject =>
  Predicate.isObject(branch) &&
  branch.type === "object" &&
  (branch.properties === undefined ||
    (Predicate.isObject(branch.properties) && Object.keys(branch.properties).length === 0));

const isArrayOfObjects = (branch: Json) =>
  Predicate.isObject(branch) &&
  branch.type === "array" &&
  Predicate.isObject(branch.items) &&
  branch.items.type === "object";

/** Cursor's CallDynamicTool strips or corrupts a nested array-or-object union. Advertise the object map. */
const preferObjectMapOverItemArray = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length !== 2) return undefined;
  const objectMap = branches.find(isObjectMap);
  const itemArray = branches.find(isArrayOfObjects);
  return objectMap && itemArray ? objectMap : undefined;
};

const compact = (
  schema: Json,
  optional: boolean,
  keepsNull: ReadonlySet<string> = new Set(),
  path = "",
): Json => {
  if (Array.isArray(schema)) return schema.map((item) => compact(item, false));
  if (!Predicate.isObject(schema)) return schema;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  let result: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" && value === true) continue;
    if (SAFE_INTEGER_BOUNDS[key] === value) continue;
    if (isNonStringEnum(key, value)) continue;
    result[key] =
      key === "properties" && Predicate.isObject(value)
        ? Object.fromEntries(
            Object.entries(value).map(([name, property]) => [
              name,
              compact(
                property,
                !required.has(name) && !keepsNull.has(`${path}/${name}`),
                keepsNull,
                `${path}/${name}`,
              ),
            ]),
          )
        : compact(value, false);
  }
  if (Array.isArray(result.anyOf)) {
    const branches = result.anyOf
      .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
      .filter((branch) => !(optional && isNullSchema(branch)) && !isJsonStringSchema(branch))
      .filter(
        (branch, index, all) =>
          all.findIndex((other) => JSON.stringify(other) === JSON.stringify(branch)) === index,
      );
    const { anyOf: _anyOf, ...rest } = result;
    const only =
      branches.length === 1
        ? branches[0]
        : (mergeTaggedObjects(branches) ??
          preferObjectMapOverItemArray(branches) ??
          mergeSameTypePrimitives(branches));
    result = Predicate.isObject(only) ? { ...only, ...rest } : { ...rest, anyOf: branches };
  }
  return result;
};

/** Paths of the properties annotated `advertiseNull`, through objects nested directly in objects. */
const advertiseNullPaths = (ast: SchemaAST.AST, path = ""): ReadonlyArray<string> => {
  const encoded = SchemaAST.toEncoded(ast);
  if (!SchemaAST.isObjects(encoded)) return [];
  return encoded.propertySignatures.flatMap(({ name, type }) => {
    const propertyPath = `${path}/${String(name)}`;
    return [
      ...(type.context?.annotations?.advertiseNull === true ? [propertyPath] : []),
      ...advertiseNullPaths(type, propertyPath),
    ];
  });
};

/**
 * The input schema T3 advertises for a tool, without JSON noise every thread pays for. Optional
 * properties lose their `null` branch unless annotated `advertiseNull`. Tagged unions become one
 * object, array-or-object maps the object map. Decoding still uses the full schema.
 */
export const advertisedJsonSchema = (tool: Tool.Any) => {
  const keepsNull = new Set(advertiseNullPaths(tool.parametersSchema.ast));
  return compact(Tool.getJsonSchema(tool), false, keepsNull) as ReturnType<
    typeof Tool.getJsonSchema
  >;
};
