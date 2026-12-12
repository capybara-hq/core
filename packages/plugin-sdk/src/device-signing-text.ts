import { sortedJson } from "./sorted-json.js";
import type { JsonValue } from "./ui.js";

/** Bilingual text shown to signers. Placeholders name top-level fields of the signed scope. */
export interface SigningTextTemplate {
  zh: string;
  en: string;
}

/** The id of a reviewed template in `permissions.deviceAccess.signingTexts`. */
export const SIGNING_TEXT_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
// The same character classes the device refuses in values displayed by its consent dialog.
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const MAX_SIGNING_TEXT_LENGTH = 4000;
const MAX_VALUE_CODE_POINTS = 120;

export function hasValidSigningPlaceholders(text: string): boolean {
  return !/[{}]/.test(text.replace(PLACEHOLDER, ""));
}

export function stripUnsafeSigningCharacters(text: string): string {
  return text.replace(UNSAFE_TEXT, "");
}

function safeField(field: string): string {
  if (field !== stripUnsafeSigningCharacters(field))
    throw new TypeError("Signing scope field names cannot contain control or format characters");
  return field;
}

function sanitizedJson(value: JsonValue): JsonValue {
  if (typeof value === "string") return stripUnsafeSigningCharacters(value);
  if (Array.isArray(value)) return value.map(sanitizedJson);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, member]) => [safeField(key), sanitizedJson(member)]),
    );
  return value;
}

function displayItem(value: JsonValue): string {
  if (typeof value !== "string") return sortedJson(sanitizedJson(value));
  const text = [...stripUnsafeSigningCharacters(value)];
  if (text.length === 0) return '""';
  if (text.length <= MAX_VALUE_CODE_POINTS) return text.join("");
  return `${text.slice(0, MAX_VALUE_CODE_POINTS).join("")}…`;
}

function display(value: JsonValue, separator: string): string {
  return Array.isArray(value) && value.length > 0
    ? value.map(displayItem).join(separator)
    : displayItem(value);
}

/**
 * Renders the exact plain text to show and sign. Display it as text at the sink. The template and
 * its values are sanitized, and each string item is cut at 120 Unicode code points with an ellipsis. Nested JSON
 * is shown in full, and fields omitted by the template are appended. Invalid placeholders and
 * unknown fields throw. Text too long for the statement is refused so no claims are dropped.
 */
export function renderSigningText(
  template: SigningTextTemplate,
  scope: JsonValue,
  locale: keyof SigningTextTemplate,
): string {
  const pattern = stripUnsafeSigningCharacters(template[locale]);
  if (!hasValidSigningPlaceholders(pattern)) throw new TypeError("Invalid signing placeholder");
  const fields =
    scope !== null && typeof scope === "object" && !Array.isArray(scope) ? scope : { scope };
  const shown = new Set<string>();
  const separator = locale === "zh" ? "、" : ", ";
  const rendered = pattern.replace(PLACEHOLDER, (_match, field: string) => {
    const value = Object.hasOwn(fields, field) ? fields[field] : undefined;
    if (value === undefined) throw new TypeError(`Unknown signing scope field "${field}"`);
    shown.add(field);
    return display(value, separator);
  });
  const lines = [rendered];
  for (const field of Object.keys(fields).sort()) {
    const value = fields[field];
    if (value === undefined) throw new TypeError(`Invalid signing scope field "${field}"`);
    if (!shown.has(field)) lines.push(`${safeField(field)}: ${display(value, separator)}`);
  }
  const text = lines.join("\n");
  if (text.length > MAX_SIGNING_TEXT_LENGTH)
    throw new RangeError(`Signing text exceeds ${MAX_SIGNING_TEXT_LENGTH} characters`);
  return text;
}
