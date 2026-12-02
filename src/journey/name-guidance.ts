const nameRequest = /\b(?:answer\s+with|respond\s+with|return|give|provide|report|state|enter|what\s+is)\s+(?:(?:only|just|the|its|their|exact|official|full|formal)\s+)*(?:([a-z][a-z-]{0,30})\s+)?name\b/i;
const nameDeclaration = /\b(?:official|formal|registered|full)\s+(?:[\w-]+\s+){0,2}name\b|\bname\s*(?::|=|\bis\b)|\b(?:named|called|known as)\b|["“‘«]/i;
const singleQuotedLabel = /(?:^|[\s(:=])'[^'\n]{1,160}'(?=$|[\s.,;:!?)])/;

// Only the public question and actor-visible page text select the fixed formatting cue.
export function requestedNameType(task: string): string | undefined {
  const request = nameRequest.exec(task);
  if (!request || /\b(?:do not|don't|never)\s*$/i.test(task.slice(0, request.index))) return;
  const type = request[1]
    ?? /^\s+of (?:the|this|that) ([a-z][a-z-]{0,30})\b/i.exec(task.slice(request.index + request[0].length))?.[1]
    ?? /\bwhich ([a-z][a-z-]{0,30})\b/i.exec(task)?.[1];
  return type?.toLowerCase();
}

export function nameFormatHint(type: string, visibleText: string): string {
  if (!/^[a-z][a-z-]{0,30}$/.test(type)) return "";
  // An explicitly named or quoted label may contain a type word, even in lowercase.
  // Leave those pages to the actor's ordinary exact-value instruction.
  if (nameDeclaration.test(visibleText) || singleQuotedLabel.test(visibleText)) return "";
  // Recognize a descriptive sentence frame without extracting or proposing the answer.
  const descriptive = new RegExp("\\b[Tt]he\\s+[\\p{Lu}\\p{Lt}\\d][\\p{L}\\p{M}\\d’'&.\\s-]{0,70}\\s+" + type + "\\b", "u");
  if (!descriptive.test(visibleText)) return "";
  return `For the requested ${type} name, fill the NAME slot in “the [NAME] ${type}”. The surrounding article and descriptive word “${type}” belong to the sentence. Put the distinctive name alone in answer and the page citation in evidenceIds. Follow the task's instructions if the page does not establish the answer.`;
}
