import type { Disposition, JourneyCase, JourneyTarget, JsonScalar } from "./case.js";

export const budgets = Object.freeze({
  attemptMs: 120_000,
  modelCalls: 12,
  modelMs: 30_000,
  outputTokens: 1024,
  productGets: 10,
  productMs: 10_000,
  responseBytes: 256 * 1024,
  observationBytes: 8 * 1024,
  links: 32,
  historyBytes: 64 * 1024,
});
export type Verdict = "pass" | "fail" | "inconclusive";
export interface ModelIdentity {
  provider: "ollama" | "openai" | "scripted";
  requested: string;
  resolved: string[];
  digest: string | null;
  settings?: { contextTokens?: number; temperature?: number; seed?: number };
}
export interface Message {
  role: "system" | "user" | "assistant";
  content: string;
}
export interface ModelBackend {
  identity: ModelIdentity;
  decide(messages: readonly Message[], signal: AbortSignal): Promise<unknown>;
  /** Detect changes in the locally selected model after the last turn. */
  finalize?(signal: AbortSignal): Promise<void>;
  /** The configured credential is redacted in both the runner and its analysis worker. */
  credentialForRedaction?(): string | undefined;
}
export function redactLiteral(text: string, credential?: string): string {
  return credential ? text.replaceAll(credential, "[REDACTED]") : text;
}

export type ProductFaultCode =
  | "TARGET_TIMEOUT" | "TARGET_UNAVAILABLE" | "TARGET_RATE_LIMIT" | "BOT_BLOCKED"
  | "SCOPE_DENIED" | "BUDGET_EXHAUSTED" | "CANCELLED" | "REDIRECT_BLOCKED" | "INCOMPLETE_BODY";
export type FaultCode = ProductFaultCode
  | "INTERNAL_ERROR" | "HISTORY_LIMIT" | "DOCUMENT_ENCODING" | "DOCUMENT_LIMIT" | "DOCUMENT_MEDIA_TYPE" | "JSON_LIMIT"
  | "INVALID_REPEAT" | "CASE_CONTAINS_CREDENTIAL" | "INVALID_PROVIDER" | "INVALID_MODEL" | "PROBE_FAILED"
  | "MODEL_AUTH" | "MODEL_CHANGED" | "MODEL_NOT_INSTALLED" | "MODEL_NOT_LOCAL" | "MODEL_PROTOCOL"
  | "MODEL_RATE_LIMIT" | "MODEL_REDIRECT" | "MODEL_REFUSAL" | "MODEL_RESPONSE_LIMIT" | "MODEL_REQUIRED"
  | "MODEL_TIMEOUT" | "MODEL_TRUNCATED" | "MODEL_UNAVAILABLE" | "PROVIDER_REQUIRED";

export interface ProductResponse {
  status: number | null;
  mediaType: string;
  body: Uint8Array;
  code?: ProductFaultCode;
}
export type ProductTransport = (url: URL, signal: AbortSignal) => Promise<ProductResponse>;
export class JourneyFault extends Error {
  constructor(readonly code: FaultCode) {
    super(code);
  }
}
export interface EvidenceEvent {
  id: string;
  kind: "page" | "api" | "denied" | "finish" | "error" | "interruption";
  atMs: number;
  path?: string;
  status?: number;
  code?: string;
  preview?: string;
  linksTruncated?: true;
  /** Archived navigation evidence. Never sent to the actor. */
  requiredLink?: "offered" | "hidden" | "absent";
}
export function documentPreview(clipped: boolean): string {
  return clipped ? "Partial document observation" : "Complete document observation";
}

export function isObservedPage(event: EvidenceEvent): boolean {
  return event.kind === "page" && !event.code && event.status !== undefined &&
    event.status >= 200 && event.status < 300 &&
    (event.preview === documentPreview(false) || event.preview === documentPreview(true));
}

export function jsonPreview(clipped: boolean): string {
  return clipped ? "Partial JSON observation" : "Complete JSON observation";
}

export interface StringSummary {
  preview: string;
  sha256: string;
}
export type ExpectedValue = JsonScalar | StringSummary;
export interface Assertion {
  id: string;
  verdict: Verdict;
  code?: string;
  expected: ExpectedValue;
  observed: ExpectedValue | { missing: true } | { type: "object" | "array" };
  evidenceIds: string[];
  coverage?: "complete" | "clipped" | "redacted" | "unavailable" | "not-read";
}
/** A measured failure decides the assessment even when another assertion is unmeasured. */
export function decisiveAssertion(assertions: readonly Assertion[]): Assertion | undefined {
  return assertions.find(a => a.verdict === "fail") ?? assertions.find(a => a.verdict === "inconclusive");
}

export interface Assessment {
  verdict: Verdict;
  code?: string;
  assertions: Assertion[];
}
export interface Attempt extends Assessment {
  ordinal: number;
  durationMs: number;
  events: EvidenceEvent[];
  disposition: Disposition | null;
  answer: string | null;
}
export interface Control extends Assessment {
  events: EvidenceEvent[];
}
export interface RunReport {
  schemaVersion: 1 | 2 | 3;
  kind: "journey_run";
  runId: string;
  mode: "live" | "scripted";
  status: "completed" | "cancelled";
  startedAt: string;
  durationMs: number;
  caseId: string;
  caseKind: JourneyCase["kind"];
  caseFingerprint: string;
  requirements:
    | { sourcePath: string; disposition: Disposition; excerptDigest?: string; answerDigest?: string }
    | {
        apiPath: string;
        requiredDocsPath: string | null;
        /** SHA-256 of the UTF-8 JSON string literal of the NFC, whitespace-normalized excerpt. */
        requiredDocsExcerptDigest?: string;
        assertionIds: string[];
      };
  target: JourneyTarget & { name: string };
  runner: { version: string; policyVersion: string; budgets: typeof budgets };
  model: ModelIdentity;
  attempts: Attempt[];
  counts: { planned: number; pass: number; fail: number; inconclusive: number; notStarted: number };
  control: Control | null;
}
