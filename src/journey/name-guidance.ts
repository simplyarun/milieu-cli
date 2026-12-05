const nameRequest = /\b(?:answer\s+with|respond\s+with|return|give|provide|report|state|enter|what\s+is)\s+(?:(?:only|just|the|its|their|exact|official|full|formal)\s+)*(?:([a-z][a-z-]{0,30})\s+)?name\b/i;
const nameDeclaration = /\b(?:official|formal|registered|full)\s+(?:[\w-]+\s+){0,2}name\b|\bname\s*(?::|=|\bis\b)|\b(?:named|called|known as)\b/i;
const quotedLabels = /"([^"\n]{1,160})"|“([^“”\n]{1,160})”|‘([^‘’\n]{1,160})’|«([^«»\n]{1,160})»|(?:^|[\s(:=])'([^'\n]{1,160})'(?=$|[\s.,;:!?)])/gu;
const genericNameWords = new Set(["your", "my", "first", "last", "full", "given", "family", "their", "user"]);
// Ordinary name text cannot consume sentence punctuation. A dotted initial is
// a separate token in a proper name, as in “A. B. Frost” or “J.P.”.
const properWord = String.raw`[\p{Lu}\p{Lt}\d][\p{L}\p{M}\d’'&-]*`;
const initials = String.raw`(?:[\p{Lu}\p{Lt}]\.)+`;
const nameToken = `(?:${initials}|${properWord})`;
const initialledName = new RegExp(`^${nameToken}(?: +${nameToken})*$`, "u");

// Only the public question and actor-visible page text select the fixed formatting cue.
export function requestedNameType(task: string): string | undefined {
  const request = nameRequest.exec(task);
  if (!request || /\b(?:do not|don't|never)\s*$/i.test(task.slice(0, request.index))) return;
  const type = request[1]
    ?? /^\s+of (?:the|this|that) ([a-z][a-z-]{0,30})\b/i.exec(task.slice(request.index + request[0].length))?.[1]
    ?? /\bwhich ([a-z][a-z-]{0,30})\b/i.exec(task)?.[1];
  const lower = type?.toLowerCase();
  return lower && !genericNameWords.has(lower) ? lower : undefined;
}

export function nameFormatHint(type: string, visibleText: string): string {
  if (!/^[a-z][a-z-]{0,30}$/.test(type)) return "";
  // An explicitly named or quoted label may contain a type word, even in lowercase.
  // Leave those pages to the actor's ordinary exact-value instruction.
  const typeWord = new RegExp(String.raw`\b${type}\b`, "iu");
  if (nameDeclaration.test(visibleText)) return "";
  for (const [quoted] of visibleText.matchAll(quotedLabels)) if (typeWord.test(quoted)) return "";
  // Consume only the article so a rejected frame cannot hide a later valid one.
  const frame = new RegExp(String.raw`\b[Tt]he +(?=([\p{Lu}\p{Lt}\d][\p{L}\p{M}\d’'&. -]{0,70}?) +${type}\b)`, "gu");
  for (const [, label] of visibleText.matchAll(frame)) {
    if (!label.includes(".") || initialledName.test(label)) {
      return `For the requested ${type} name, fill the NAME slot in “the [NAME] ${type}”. The surrounding article and descriptive word “${type}” belong to the sentence. Put the distinctive name alone in answer and the page citation in evidenceIds. Follow the task's instructions if the page does not establish the answer.`;
    }
  }
  return "";
}
