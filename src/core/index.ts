export type {
  BridgeId, BridgeName, BridgeResult, BridgeStatus, Check, CheckStatus,
  CliErrorKind, ContentSource, HttpError, HttpErrorKind, HttpFailure, HttpResponse, HttpSuccess,
  ScanContext, ScanErrorKind, ScanFailure, ScanOptions, ScanOutcome, ScanRequestSummary, ScanResult,
} from "./types.js";
export { scan } from "./scan.js";
export { compareReports } from "./diff.js";
export type { AuthSummary, Coverage, DiffFinding, DiffOptions, FindingEvidence, ReportDiff, RouteSummary } from "./diff.js";
export { parseScanReport, validateReport } from "./validate-report.js";
export { getVersion } from "./version.js";
export { resolveExplanation, CHECK_EXPLANATIONS } from "./explanations.js";
export type { ExplanationEntry } from "./explanations.js";
