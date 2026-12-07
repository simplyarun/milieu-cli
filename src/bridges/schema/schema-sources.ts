import { isRecord } from "../../utils/record.js";
import type { OasOperation, OasParameter, OasPathItem, OasRequestBody, OasResponse, OasSchema, OasSchemaObject, ParsedOpenApiSpec } from "./oas-types.js";

/** One budget per inspection. Shared references count again each time their contents are traversed. */
export class SchemaWorkBudget {
  constructor(private remaining = 2_000_000) {}

  charge(units = 1): void {
    this.remaining -= units;
    if (this.remaining < 0) throw new SchemaWorkLimit();
  }
}

export class SchemaWorkLimit extends Error {
  constructor() { super("OpenAPI inspection exceeded its work limit"); }
}

function supportsJsonSchema(spec: ParsedOpenApiSpec | undefined): boolean {
  return /^3\.(?:[1-9]\d*)\./.test(spec?.openapi ?? "");
}

const SCHEMA_ANNOTATIONS = new Set(["$ref", "description", "title", "$comment", "default", "example", "examples", "deprecated", "readOnly", "writeOnly"]);

/** Follow JSON Pointers in this document. Named anchors and other resources require a different resolver. */
function localValue(spec: ParsedOpenApiSpec | undefined, raw: unknown, budget: SchemaWorkBudget | undefined, kind: "object" | "schema" | "path" = "object"): unknown {
  budget?.charge();
  let value = raw;
  let description: string | undefined;
  const visited = new Set<string>();
  const modern = supportsJsonSchema(spec);
  while (isRecord(value) && "$ref" in value) {
    const ref = value.$ref;
    if (typeof ref !== "string" || !ref.startsWith("#/") || ref.length > 8192 || visited.has(ref) || visited.size >= 64) return;
    budget?.charge();
    visited.add(ref);
    // Sibling operations, parameters or servers could collide with the
    // referenced item. Do not silently drop or override either definition.
    if (kind === "path" && Object.keys(value).some(key => !key.startsWith("x-") && !["$ref", "summary", "description"].includes(key))) return;
    if (modern) {
      // Schema $ref siblings apply alongside the target. Unsupported structural
      // siblings cannot safely be dropped or combined by shallow object spread.
      if (kind === "schema" && Object.keys(value).some(key => !key.startsWith("x-") && !SCHEMA_ANNOTATIONS.has(key))) return;
      if (typeof value.description === "string") description ??= value.description;
    }
    let pointer: string;
    try { pointer = decodeURIComponent(ref.slice(2)); } catch { return; }
    const tokens = pointer.split("/");
    budget?.charge(tokens.length);
    if (tokens.length > 128) return;
    value = spec;
    for (const token of tokens) {
      if (/~(?![01])/.test(token)) return;
      const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return;
      // An embedded JSON Schema resource changes the base for references within it.
      if (kind === "schema" && modern && Object.hasOwn(value, "$id")) return;
      value = (value as Record<string, unknown>)[key];
    }
  }
  if (description !== undefined) {
    if (isRecord(value)) return { ...value, description };
    // Boolean schemas declare no types or fields, but a 3.1 use site can
    // still supply a field description alongside its $ref to a boolean.
    if (kind === "schema" && typeof value === "boolean") return { description };
  }
  return value;
}

export function resolvePathItem(spec: ParsedOpenApiSpec | undefined, path: string, budget?: SchemaWorkBudget): OasPathItem | undefined {
  const value = localValue(spec, spec?.paths?.[path], budget, "path");
  return isRecord(value) ? value as OasPathItem : undefined;
}

/** Operations inherit path parameters, overriding by (in, name) in both dialects. */
export function operationParameters(spec: ParsedOpenApiSpec | undefined, path: string, op: OasOperation, budget?: SchemaWorkBudget): OasParameter[] {
  const effective: OasParameter[] = [];
  // Keyed by the two strings as they are: a combined key would copy each
  // name once for every operation that reads the parameter.
  const positions = new Map<string, Map<string, number>>();
  const unmerged: OasParameter[] = [];
  for (const group of [resolvePathItem(spec, path, budget)?.parameters, op.parameters]) {
    if (!Array.isArray(group)) continue;
    budget?.charge(group.length);
    for (const raw of group) {
      const parameter = localValue(spec, raw, budget);
      if (isRecord(parameter) && typeof parameter.name === "string" && typeof parameter.in === "string") {
        let names = positions.get(parameter.in);
        if (!names) positions.set(parameter.in, names = new Map());
        let position = names.get(parameter.name);
        if (position === undefined) names.set(parameter.name, position = effective.length);
        effective[position] = parameter as OasParameter;
      } else if (isRecord(raw)) {
        // Keep unresolved refs and incomplete inline parameters visible to the
        // checks that can still inspect them (or must decline to probe).
        unmerged.push(raw);
      }
    }
  }
  return [...effective, ...unmerged];
}

export function resolveRequestBody(spec: ParsedOpenApiSpec | undefined, op: OasOperation, budget?: SchemaWorkBudget): OasRequestBody | undefined {
  const body = localValue(spec, op.requestBody, budget);
  return isRecord(body) && isRecord(body.content) ? body as OasRequestBody : undefined;
}

function resolveSchema(spec: ParsedOpenApiSpec | undefined, schema: OasSchema | undefined, budget?: SchemaWorkBudget): OasSchema | undefined {
  const value = localValue(spec, schema, budget, "schema");
  if (typeof value === "boolean" && supportsJsonSchema(spec)) return value;
  if (!isRecord(value) || "$dynamicRef" in value || "$recursiveRef" in value) return;
  return value as OasSchemaObject;
}

export function declaresType(spec: ParsedOpenApiSpec | undefined, schema: OasSchema | undefined, budget?: SchemaWorkBudget): boolean | undefined {
  if (typeof schema !== "object") return false;
  const type = schema.type;
  if (typeof type === "string" && type.trim() !== "") return true;
  if (Array.isArray(type)) budget?.charge(type.length);
  if (supportsJsonSchema(spec) && Array.isArray(type) && type.length > 0 &&
      type.every(item => typeof item === "string" && item.trim() !== "")) return true;
  return schemaForFields(spec, schema, budget) ? false : undefined;
}

function mediaSchemas(spec: ParsedOpenApiSpec | undefined, content: OasRequestBody["content"], budget?: SchemaWorkBudget): (OasSchema | undefined)[] {
  const mediaTypes = Object.values(content ?? {});
  budget?.charge(mediaTypes.length);
  return mediaTypes.filter(media => media?.schema != null).map(media => resolveSchema(spec, media.schema, budget));
}

/** An undefined entry means a declared source could not be inspected. */
function requestSchemas(spec: ParsedOpenApiSpec | undefined, op: OasOperation, parameters: OasParameter[], budget?: SchemaWorkBudget): (OasSchema | undefined)[] {
  if (spec?.swagger !== "2.0") {
    if (!op.requestBody) return [];
    const body = resolveRequestBody(spec, op, budget);
    return body ? mediaSchemas(spec, body.content, budget) : [undefined];
  }
  const schemas = parameters.flatMap(p => p.$ref ? [undefined] : p.in === "body" && p.schema ? [resolveSchema(spec, p.schema, budget)] : []);
  const form = parameters.filter(p => p.in === "formData");
  if (form.length) {
    schemas.push({
      type: form.every(p => typeof p.type === "string" && p.type.trim()) ? "object" : undefined,
      properties: Object.fromEntries(form.map(p => [p.name!, { type: p.type, description: p.description }])),
      required: form.filter(p => p.required === true).map(p => p.name!),
    });
  }
  return schemas;
}

/** Resolve each operation in its path's scope once for the checks that grade request inputs. */
export function inspectRequests(spec: ParsedOpenApiSpec | undefined, ops: [string, string, OasOperation][], budget?: SchemaWorkBudget) {
  return ops.map(([path, , op]) => {
    const parameters = operationParameters(spec, path, op, budget);
    return { path, op, parameters, schemas: requestSchemas(spec, op, parameters, budget) };
  });
}

export function responseSchemas(spec: ParsedOpenApiSpec | undefined, response: OasResponse | undefined, budget?: SchemaWorkBudget): (OasSchema | undefined)[] {
  const value = localValue(spec, response, budget);
  if (!isRecord(value)) return response?.$ref ? [undefined] : [];
  const resolved = value as OasResponse;
  if (spec?.swagger !== "2.0") return mediaSchemas(spec, resolved.content, budget);
  return resolved.schema ? [resolveSchema(spec, resolved.schema, budget)] : [];
}

export function schemaForFields(spec: ParsedOpenApiSpec | undefined, schema: OasSchema | undefined, budget?: SchemaWorkBudget): OasSchemaObject | undefined {
  const resolved = resolveSchema(spec, schema, budget);
  // Boolean schemas have no named fields. Applicators and embedded resources
  // need deeper evaluation before we can attribute fields or descriptions.
  if (typeof resolved === "boolean") return {};
  if (resolved && ["allOf", "anyOf", "oneOf", "if", "then", "else", "not", "dependentSchemas", "$id"].some(key => Object.hasOwn(resolved, key))) return;
  return resolved;
}
