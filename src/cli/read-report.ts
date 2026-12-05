import type { ScanResult } from "../core/types.js";
import { parseScanReport } from "../core/validate-report.js";
import { readJsonFile } from "../utils/read-json-file.js";

export async function readReport(path: string): Promise<ScanResult> {
  try {
    const value = await readJsonFile(path, 32 * 1024 * 1024);
    return parseScanReport(value);
  } catch (error) {
    throw new Error(path + ": " + (error instanceof Error ? error.message : "could not read report"));
  }
}
