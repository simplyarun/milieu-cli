import { htmlElements } from "../../utils/html.js";
import { parseReference } from "../../utils/url.js";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { Check } from "../../core/types.js";
import { addTypeName, schemaOrgUrl } from "./json-ld.js";

/** Combine JSON-LD observations from all graph nodes with Microdata on the same document. */
export function checkSchemaOrg(
  html: string | Iterable<DefaultTreeAdapterTypes.Element>,
  jsonLdCheck: { data?: { schemaOrgTypes?: string[]; schemaOrgTypesTruncated?: boolean } },
): Check {
  const id = "schema_org";
  const label = "Schema.org Markup";
  const types = new Set(jsonLdCheck.data?.schemaOrgTypes ?? []);
  const sources: ("json-ld" | "microdata")[] = types.size ? ["json-ld"] : [];
  let truncated = jsonLdCheck.data?.schemaOrgTypesTruncated ?? false;
  let microdata = false;
  const read = new Set<string>();
  for (const element of typeof html === "string" ? htmlElements(html) : html) {
    const itemtype = element.attrs.find(attr => attr.name === "itemtype")?.value;
    // A formatting element left open is rebuilt in every later paragraph, and its copies add nothing to the types.
    if (itemtype === undefined || read.has(itemtype)) continue;
    read.add(itemtype);
    for (const token of itemtype.split(/\s+/)) {
      const url = parseReference(token);
      if (!url || !schemaOrgUrl(url) || url.search || url.hash) continue;
      const name = url.pathname.split("/").pop();
      if (!name) continue;
      microdata = true;
      if (!addTypeName(types, name)) truncated = true;
    }
  }
  if (microdata) sources.push("microdata");
  if (types.size === 0) {
    return {
      id,
      label,
      status: "fail",
      detail: "No Schema.org markup found",
    };
  }

  // Build detail string based on sources
  const typesStr = [...types].join(", ") + (truncated ? " (sample)" : "");
  let detail: string;
  if (sources.includes("json-ld") && sources.includes("microdata")) {
    detail = `Schema.org types found via JSON-LD and Microdata: ${typesStr}`;
  } else if (sources.includes("json-ld")) {
    detail = `Schema.org types found via JSON-LD: ${typesStr}`;
  } else {
    detail = `Schema.org types found via Microdata: ${typesStr}`;
  }

  return {
    id,
    label,
    status: "pass",
    detail,
    data: { types: [...types], sources, ...(truncated && { truncated }) },
  };
}
