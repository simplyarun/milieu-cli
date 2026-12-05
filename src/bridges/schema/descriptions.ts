import type { Check } from "../../core/types.js";
import type { ParsedOpenApiSpec } from "./oas-types.js";
import { collectOperations } from "./oas-types.js";
import { operationParameters, requestSchemas, schemaForFields, type SchemaWorkBudget } from "./schema-sources.js";

/**
 * Keys a parameter's name or description for counting it once. A string is its
 * own key. Only strings are graded, so other values need not be told apart
 * exactly: a primitive is keyed as JSON prints it, and every object or array
 * shares one key, because printing one can expand shared YAML aliases far past
 * the size of the document.
 */
function valueTokens(): (value: unknown) => unknown {
  const printed = new Map<string, number>();
  return value => {
    if (typeof value === "string") return value;
    const text = typeof value === "object" && value !== null ? "object" : JSON.stringify(value) ?? "null";
    let token = printed.get(text);
    if (token === undefined) printed.set(text, token = printed.size);
    return token;
  };
}

export function checkDescriptions(spec: ParsedOpenApiSpec | undefined, ops = collectOperations(spec), budget?: SchemaWorkBudget): Check {
  budget?.charge(ops.length);
  const id = "schema_descriptions";
  const label = "Field Descriptions";
  let sampled = 0;
  let withDescription = 0;
  // A parameter counts once per path, location, name and description, however
  // many operations inherit it. Only operations of one path can repeat it, so
  // what a path has counted is dropped after the last of them.
  const counted = new Map<string, Record<"path" | "query", Map<unknown, Set<unknown>>>>();
  const lastOperation = new Map(ops.map(([path], index): [string, number] => [path, index]));
  const nameToken = valueTokens();
  const descriptionToken = valueTokens();
  // Looking for text reads a blank description to its end, so one shared by
  // many operations is read once.
  const hasText = new Map<string, boolean>();
  function count(description: unknown) {
    sampled++;
    if (typeof description !== "string") return;
    let text = hasText.get(description);
    if (text === undefined) hasText.set(description, text = description.trim() !== "");
    if (text) withDescription++;
  }
  for (const [index, [path, , op]] of ops.entries()) {
    let names = counted.get(path);
    for (const param of operationParameters(spec, path, op, budget)) {
      if (param.$ref !== undefined) return { id, label, status: "error", detail: "A referenced parameter could not be inspected" };
      if (param.in !== "path" && param.in !== "query") continue;
      if (!names) counted.set(path, names = { path: new Map(), query: new Map() });
      const name = nameToken(param.name);
      let descriptions = names[param.in].get(name);
      if (!descriptions) names[param.in].set(name, descriptions = new Set());
      const description = descriptionToken(param.description);
      if (descriptions.has(description)) continue;
      descriptions.add(description);
      count(param.description);
    }
    for (const raw of requestSchemas(spec, path, op, budget)) {
      const schema = schemaForFields(spec, raw, budget);
      if (!schema) return { id, label, status: "error", detail: "Could not inspect all request fields due to a reference or schema composition" };
      const properties = Object.values(schema.properties ?? {});
      budget?.charge(properties.length);
      for (const field of properties) {
        const prop = schemaForFields(spec, field, budget);
        if (!prop && field && typeof field === "object") return { id, label, status: "error", detail: "Could not inspect a referenced or composed request property" };
        count(prop?.description);
      }
    }
    if (lastOperation.get(path) === index) counted.delete(path);
  }
  if (sampled === 0) return { id, label, status: "error", detail: "No parameters or properties to evaluate", data: { sampled, withDescription } };
  const ratio = withDescription / sampled;
  if (ratio >= 0.8) return { id, label, status: "pass", detail: `${withDescription} of ${sampled} fields have descriptions`, data: { sampled, withDescription } };
  if (ratio >= 0.4) return { id, label, status: "partial", detail: `${withDescription} of ${sampled} fields have descriptions`, data: { sampled, withDescription } };
  return { id, label, status: "fail", detail: `Only ${withDescription} of ${sampled} fields have descriptions`, data: { sampled, withDescription } };
}
