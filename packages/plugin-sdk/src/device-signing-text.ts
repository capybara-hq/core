import { sortedJson } from "./sorted-json.js";
import type { JsonValue } from "./ui.js";

/** Bilingual text shown to signers. Placeholders name top-level fields of the signed scope. */
export interface SigningTextTemplate {
  zh: string;
  en: string;
}

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const display = (value: JsonValue): string =>
  typeof value === "string" ? value : sortedJson(value);

/**
 * Renders a reviewed template. Arrays use the locale's list separator. Each substitution is cut
 * at 120 Unicode code points before escaping HTML metacharacters. An unknown field throws.
 */
export function renderSigningText(
  template: SigningTextTemplate,
  scope: JsonValue,
  locale: keyof SigningTextTemplate,
): string {
  return template[locale].replace(/\{([^{}]+)\}/g, (_match, field: string) => {
    if (
      scope === null ||
      typeof scope !== "object" ||
      Array.isArray(scope) ||
      !Object.hasOwn(scope, field)
    )
      throw new TypeError(`Unknown signing scope field "${field}"`);
    const value = scope[field];
    if (value === undefined) throw new TypeError(`Unknown signing scope field "${field}"`);
    const text = Array.isArray(value)
      ? value.map(display).join(locale === "zh" ? "、" : ", ")
      : display(value);
    return [...text]
      .slice(0, 120)
      .join("")
      .replace(/[&<>"']/g, (character) => ENTITIES[character] ?? character);
  });
}
