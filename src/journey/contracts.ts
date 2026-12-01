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
  /** Removes configured provider secrets from text before emission. */
  redact?(text: string): string;
}
export interface ProductResponse {
  status: number | null;
  mediaType: string;
  body: Uint8Array;
  code?: string;
}
export type ProductTransport = (url: URL, signal: AbortSignal) => Promise<ProductResponse>;
export class JourneyFault extends Error {
  constructor(readonly code: string) {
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
  schemaVersion: 1 | 2;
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
    | { sourcePath: string; disposition: Disposition }
    | {
        apiPath: string;
        requiredDocsPath: string | null;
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
