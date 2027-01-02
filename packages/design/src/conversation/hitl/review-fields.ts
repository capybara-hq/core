/**
 * Split a validated JSON object at top-level delimiters only. Re-serializing the
 * parsed object would discard duplicate keys and round some numeric inputs.
 */
export function reviewFields(text: string) {
  try {
    const doc: unknown = JSON.parse(text);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return;
  } catch {
    return;
  }
  return splitFields(text);
}

function splitFields(text: string) {
  const fields: { offset: number; name: string; value: string }[] = [];
  let depth = 0;
  let start = 0;
  let colon = 0;
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]/gu)) {
    const ch = token[0];
    if (ch.startsWith('"')) continue;
    if (depth === 1 && ch === ":") colon = token.index;
    if (depth === 1 && (ch === "," || ch === "}") && colon > start) {
      const name: string = JSON.parse(text.slice(start, colon));
      const raw = text.slice(colon + 1, token.index).trim();
      // Keep string delimiters, including on empty strings and multiline inputs.
      const value = raw.startsWith('"') ? `"${JSON.parse(raw)}"` : raw;
      fields.push({ offset: start, name, value });
    }
    if (ch === "{" || ch === "[") depth++;
    if (depth === 1 && (ch === "{" || ch === ",")) start = token.index + 1;
    if (ch === "}" || ch === "]") depth--;
  }
  return fields.length ? fields : undefined;
}
