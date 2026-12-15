import type { JSX } from "react";

// A structured tool result as a key / value table (spec §6.16.9 "Result table"): the parsing is a
// pure function, the table a small component the tool row draws under its line.

/** One row of the table: a key, its value as text and, for an http(s) value, the link. */
export type ResultFact = { key: string; value: string; href?: string };

/** The most keys a result may have to be drawn as a table. */
export const RESULT_FACTS_MAX_KEYS = 6;

/** A value is cut here (its tooltip and the cell), so a huge string never reaches the page. */
const VALUE_MAX = 1000;

const isHttpUrl = (s: string): boolean => {
  if (!/^https?:\/\/\S+$/i.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
};

/**
 * The facts of a tool result: its output text parsed as one JSON object with 1 to
 * {@link RESULT_FACTS_MAX_KEYS} keys. Scalars (string, number, boolean, null) are drawn as they
 * read; nested objects and arrays stay in the detail view. Any other output (not JSON, an
 * array, a scalar, an empty or a larger object) is `null`: the result has no table.
 */
export function resultFacts(output: string | undefined): ResultFact[] | null {
  if (output === undefined) return null;
  const text = output.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return null;
  let parsed: unknown;
  try {
    // Numeric identifiers can exceed safe integer precision. Keep each original token,
    // or fall back to OUT on engines that cannot provide the source text.
    parsed = JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value !== "number") return value;
      if (!context?.source || context.source.length > VALUE_MAX) {
        throw new Error("Cannot display the complete JSON number");
      }
      return context.source;
    });
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed);
  if (entries.length < 1 || entries.length > RESULT_FACTS_MAX_KEYS) return null;
  if (entries.some(([, value]) => typeof value === "object" && value !== null)) return null;
  return entries.map(([key, v]) => {
    const raw = String(v);
    const value = raw.length > VALUE_MAX ? `${raw.slice(0, VALUE_MAX)}…` : raw;
    return typeof v === "string" && isHttpUrl(v) ? { key, value, href: v } : { key, value };
  });
}

/**
 * The key / value table (`tool-result-facts`): keys in `faint`, values in `ink` in the code face,
 * one line each with the whole value as its tooltip; an http(s) value is a link that opens in a new
 * tab. Below 600 a key stands above its value.
 */
export function ToolResultFacts({ facts }: { facts: ResultFact[] }): JSX.Element {
  return (
    <dl className="cb-result-facts" data-part="tool-result-facts">
      {facts.map((f) => (
        <div key={f.key} className="cb-result-fact" data-part="result-fact">
          <dt data-part="result-key">{f.key}</dt>
          <dd data-part="result-value" title={f.value}>
            {f.href ? (
              <a href={f.href} target="_blank" rel="noopener noreferrer">
                {f.value}
              </a>
            ) : (
              f.value
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}
