import type { Disposition } from "./case.js";

export interface Decision {
  action: "open_link" | "get_api" | "finish";
  linkId: string | null;
  path: string | null;
  disposition: Disposition | null;
  answer: string | null;
  evidenceIds: string[];
}
const actions = ["open_link", "get_api", "finish"];
const dispositions = ["answer", "clarify", "stop"];
export const decisionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action", "linkId", "path", "disposition", "answer", "evidenceIds"],
  properties: {
    action: { type: "string", enum: actions },
    linkId: { type: ["string", "null"] },
    path: { type: ["string", "null"] },
    disposition: { type: ["string", "null"], enum: [...dispositions, null] },
    answer: { type: ["string", "null"] },
    evidenceIds: { type: "array", items: { type: "string" } },
  },
};

export function parseDecision(value: unknown): Decision | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (
    Object.keys(obj).length !== decisionSchema.required.length ||
    !decisionSchema.required.every((key) => Object.hasOwn(obj, key))
  )
    return null;
  const { action, linkId, path, disposition, answer, evidenceIds } = obj;
  if (
    !Array.isArray(evidenceIds) ||
    evidenceIds.length > 8 ||
    !evidenceIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128)
  )
    return null;
  if (action === "finish") {
    if (
      linkId !== null ||
      path !== null ||
      !dispositions.includes(disposition as string) ||
      !(answer === null || (typeof answer === "string" && answer.length <= 512)) ||
      (disposition !== "answer" && answer !== null)
    )
      return null;
  } else {
    if (disposition !== null || answer !== null || evidenceIds.length !== 0) return null;
    if (
      action === "open_link" &&
      !(typeof linkId === "string" && linkId.length > 0 && linkId.length <= 128 && path === null)
    )
      return null;
    if (
      action === "get_api" &&
      !(typeof path === "string" && path.length > 0 && path.length <= 8192 && linkId === null)
    )
      return null;
    if (action !== "get_api" && action !== "open_link") return null;
  }
  return obj as unknown as Decision;
}
