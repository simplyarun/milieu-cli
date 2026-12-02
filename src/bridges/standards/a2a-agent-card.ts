import { parseReference } from "../../utils/url.js";
import { isRecord, unmeasured } from "./probe-evidence.js";
import type { Check } from "../../core/types.js";
import { httpGet } from "../../utils/http-client.js";

const CARD_PATHS = ["/.well-known/agent-card.json", "/.well-known/agent.json"];

function hasEndpoint(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const url = parseReference(value);
  return url?.protocol === "https:" || url?.protocol === "http:";
}

function isAgentCard(body: string): boolean {
  try {
    const card: unknown = JSON.parse(body);
    if (!isRecord(card) || typeof card.name !== "string" || !card.name.trim()) return false;
    // v1 cards list interfaces. Older cards advertise a single service URL.
    return hasEndpoint(card.url) || (Array.isArray(card.supportedInterfaces) &&
      card.supportedInterfaces.some((entry: unknown) => isRecord(entry) && hasEndpoint(entry.url)));
  } catch {
    return false;
  }
}

export async function checkA2aAgentCard(baseUrl: string, timeout?: number): Promise<Check> {
  const id = "standards_a2a_agent_card";
  const label = "A2A Agent Card";
  const canonicalUrl = new URL(CARD_PATHS[0], baseUrl).href;
  let canonicalStatus: number | null = null;
  let incomplete = false;
  for (const path of CARD_PATHS) {
    const url = new URL(path, baseUrl).href;
    const result = await httpGet(url, { timeout, headers: { Accept: "application/json" } });
    if (url === canonicalUrl) canonicalStatus = result.ok ? result.status : result.error.statusCode ?? null;
    incomplete ||= unmeasured(result);
    if (result.ok && !unmeasured(result) && isAgentCard(result.body)) {
      return { id, label, status: "pass", detail: `A2A Agent Card found at ${path}`, data: { url, statusCode: result.status } };
    }
    if (!result.ok && result.error.kind === "request_budget_exhausted") {
      return { id, label, status: "error", detail: "A2A Agent Card discovery incomplete: scan request budget exhausted", data: { url } };
    }
  }
  if (incomplete) return { id, label, status: "error", detail: "A2A Agent Card discovery incomplete", data: { url: canonicalUrl, statusCode: canonicalStatus } };
  return { id, label, status: "fail", detail: "No A2A Agent Card with a name and service endpoint found", data: { url: canonicalUrl, statusCode: canonicalStatus, measured: true } };
}
