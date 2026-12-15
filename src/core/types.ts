import type { HttpSuccess, HttpResponse } from "../utils/http-types.js";
export type { HttpErrorKind, HttpError, HttpSuccess, HttpFailure, HttpResponse } from "../utils/http-types.js";
import type { ParsedOpenApiSpec } from "../bridges/schema/oas-types.js";

// === Check Status ===

/** Status of an individual check within a bridge */
export type CheckStatus = "pass" | "partial" | "fail" | "error";

/** A single check result */
export interface Check {
  /** Machine-readable check identifier, e.g. "https_available", "robots_txt_present" */
  id: string;
  /** Human-readable label for display */
  label: string;
  /** Check outcome */
  status: CheckStatus;
  /** Optional detail string shown in verbose mode */
  detail?: string;
  /** Optional structured data for JSON output (e.g., crawler directives, schema types) */
  data?: Record<string, unknown>;
  /** Why this check result matters for AI agent readiness */
  why?: string;
}

// === Content Source ===

/** A text content blob with its source label, used for multi-source signal scanning */
export interface ContentSource {
  /** The text content to scan */
  content: string;
  /** Human-readable source label (e.g., "homepage", "llms.txt", "/docs") */
  source: string;
}

// === Bridge Types ===

export const BRIDGES = {
  1: { id: 1, name: "Reachability" },
  2: { id: 2, name: "Standards" },
  3: { id: 3, name: "Separation" },
  4: { id: 4, name: "Schema" },
  5: { id: 5, name: "Context" },
} as const;
export type BridgeId = keyof typeof BRIDGES;
export type BridgeName = typeof BRIDGES[BridgeId]["name"];
export const BRIDGE_NAMES = Object.values(BRIDGES).map(bridge => bridge.name);

/** Bridge evaluation status */
export type BridgeStatus = "evaluated" | "not_evaluated";

/** Result of a single bridge assessment */
export type BridgeResult<Id extends BridgeId = BridgeId> = typeof BRIDGES[Id] & {
  /** Whether this bridge ran or a prerequisite prevented evaluation */
  status: BridgeStatus;
  /** Score 0-100, or null for an unmeasured bridge or the Separation inventory */
  score: number | null;
  /** Score category for scored bridges, null for unscored */
  scoreLabel: "pass" | "partial" | "fail" | null;
  /** Individual checks within this bridge, empty array for stubs */
  checks: Check[];
  /** Time in milliseconds to evaluate this bridge */
  durationMs: number;
  /** Optional message about the bridge's evaluation */
  message?: string;
  /** Eligible checks (not skipped by policy) and how many returned a measured status. Set on evaluated bridges of a scan. */
  measurement?: { measured: number; eligible: number };
  /** If true, scan should abort -- no further bridges attempted */
  abort?: boolean;
  /** Transport error or address policy that stopped the scan */
  abortReason?: string;
};

// === Scan Types ===

/** Options passed to the scan function */
export interface ScanOptions {
  /** Per-request HTTP timeout in milliseconds (default: 10000) */
  timeout?: number;
  /** @deprecated Verbosity is controlled by the renderer. */
  verbose?: boolean;
  /** @deprecated The library is silent. Use onProgress to receive updates. */
  silent?: boolean;
  /** Called when the scan enters a new stage. Errors thrown by the callback, and rejections of a returned promise, are ignored. */
  onProgress?: (stage: string) => void;
  /** Cancel an in-progress scan. */
  signal?: AbortSignal;
  /** Overall scan deadline in milliseconds, including DNS, redirects, retries and queuing. */
  deadlineMs?: number;
  /** Allow fallback discovery through the public APIs.guru registry (default true). */
  registryLookup?: boolean;
  /** Maximum simultaneous outbound HTTP requests (default: 8) */
  maxConcurrency?: number;
  /** Maximum outbound HTTP request attempts for the whole scan, counting every redirect hop and retry (default: 150) */
  maxRequests?: number;
}

export interface SharedState {
  pageBody?: string;
  pageUrl?: string;
  pageHeaders?: Record<string, string>;
  pageResponse?: HttpSuccess;
  /** The homepage body was withheld from parsing because its markup exceeds the node or formatting-nesting limit. */
  pageOverHtmlLimit?: boolean;
  robotsSitemaps?: string[];
  /** robotsSitemaps may stop short of the Sitemap lines robots.txt declares: the list was cut, or the file was cut or not read. */
  robotsSitemapsCut?: boolean;
  openApiCheck?: Check;
  graphqlCheck?: Check;
  openApiDocumentUrls?: string[];
  /** The detected spec as JSON text, the form in which it crosses between bridges. */
  openApiSpecText?: string | null;
  /** That text parsed, in the bridges that read it. */
  openApiSpec?: ParsedOpenApiSpec | null;
  openApiDetected?: boolean;
  openApiDiscoveryIncomplete?: boolean;
  openApiHasWebhooks?: boolean;
  openApiHasCallbacks?: boolean;
  graphqlDetected?: boolean;
  llmsTxtBody?: string | null;
  rootLlmsResponse?: HttpResponse;
  /** What the contact check reports of security.txt, or null. Standards reads it, so that no later bridge holds the file. */
  securityTxtContact?: Pick<Check, "detail" | "data"> | null;
  securityTxtIncomplete?: boolean;
  /** The Terms link Standards found in the homepage it parsed, or null: Context holds the parsed spec and does not parse the page too. */
  pageTermsUrl?: string | null;
}

/** Context shared across bridge checks during a single scan */
export interface ScanContext {
  /** The normalized origin used by all bridges */
  url: string;
  /** Normalized domain extracted from URL (e.g., "example.com") */
  domain: string;
  /** Base URL with protocol (e.g., "https://example.com") */
  baseUrl: string;
  /** Scan options */
  options: ScanOptions;
  /** Shared data between bridges (e.g., Bridge 2 OpenAPI result reused by Bridge 3) */
  shared: SharedState;
}

/** Effective scan-wide baseline for HTTP probes and the coordinator's physical attempt counts.
 * Individual probes can have shorter deadlines.
 */
export interface ScanRequestSummary {
  timeoutMs: number;
  deadlineMs?: number;
  registryLookup?: boolean;
  maxConcurrency: number;
  maxRequests: number;
  started: number;
  denied: number;
}

/** A completed scan -- this is the JSON output public API contract */
export interface ScanResult {
  /** Discriminant: a completed scan. Mirrors HttpResponse's `ok` field. */
  ok: true;
  /** Scanner package version. Comparing saved reports requires identical versions. */
  version: string;
  /** The normalized scan origin. Older saved reports can contain the original input here. */
  url: string;
  /** Normalized origin actually scanned; paths and query strings are not scoped */
  scannedOrigin: string;
  /** True when no overall score was possible or the request budget denied a probe */
  incomplete: boolean;
  /** Absent from reports produced before request context was recorded. */
  requestContext?: ScanRequestSummary;
  /** ISO 8601 timestamp when scan started */
  timestamp: string;
  /** Total scan duration in milliseconds */
  durationMs: number;
  /** Rounded average of scored bridges, or null when none could be scored. */
  overallScore: number | null;
  /** Null when the overall score is unavailable. */
  overallScoreLabel: "pass" | "partial" | "fail" | null;
  /** Results for each bridge (always 5 entries, in order) */
  bridges: [BridgeResult<1>, BridgeResult<2>, BridgeResult<3>, BridgeResult<4>, BridgeResult<5>];
}

/** Why a scan could not produce a result. */
export type ScanErrorKind = "invalid_url" | "invalid_options" | "scan_cancelled" | "scan_failed";

export type CliErrorKind = ScanErrorKind | "diff_failed" | "usage_error";

/** A scan that never produced a result. Mirrors HttpFailure. */
export interface ScanFailure {
  ok: false;
  error: { kind: ScanErrorKind; message: string };
}

/**
 * The outcome of `scan()`: either a completed `ScanResult` (`ok: true`) or a
 * `ScanFailure` (`ok: false`). Like the HTTP client, `scan()` never throws —
 * narrow on `.ok` before using the result.
 */
export type ScanOutcome = ScanResult | ScanFailure;
