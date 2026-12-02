import { mediaType } from "../../utils/http-types.js";
import { isRecord, unmeasured } from "../standards/probe-evidence.js";
import { looksLikeHtml } from "../../utils/html.js";
import type { Check } from "../../core/types.js";
import { httpGet } from "../../utils/http-client.js";

export async function checkAgentsJson(baseUrl: string, timeout?: number): Promise<Check> {
  const id = "context_agents_json";
  const label = "agents.json";
  const url = `${baseUrl}/.well-known/agents.json`;
  const result = await httpGet(url, { timeout: Math.min(timeout ?? 10000, 3000), headers: { Accept: "application/json" } });
  const data = { url, measured: !unmeasured(result), statusCode: result.ok ? result.status : result.error.statusCode ?? null };
  if (unmeasured(result)) return { id, label, status: "error", detail: "agents.json could not be fully measured", data };
  if (!result.ok) return { id, label, status: "fail", detail: "No agents.json found at /.well-known/agents.json", data };
  const mime = mediaType(result.headers);
  if (mime !== "text/html" && mime !== "application/xhtml+xml" && !looksLikeHtml(result.body)) {
    try {
      if (isRecord(JSON.parse(result.body))) return { id, label, status: "pass", detail: "agents.json found with a JSON object", data };
    } catch { /* The published body must parse as JSON. */ }
  }
  return { id, label, status: "fail", detail: "agents.json did not contain a JSON object", data };
}
