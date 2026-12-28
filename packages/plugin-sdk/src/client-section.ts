import { isSafePackagePath } from "./plugin-package.js";

/** The only design surface painted by stylesheets uploaded by an organization. */
export const ORG_CLIENT_ACCENT_SELECTOR = '[data-part="org-style-accent"]';

/** Browser execution realms an entry can declare. */
export const CLIENT_REALMS = ["isolated", "inPage"] as const;
export type ClientRealm = (typeof CLIENT_REALMS)[number];

/**
 * The client section of a plugin's extension (client extensions spec §4.1): the browser bundle, CSS
 * files and assets under `./dist/client/`, each pinned by a sha384 integrity. Written by the packer.
 */
export interface PluginClientSection {
  /** `./dist/client/client.mjs`; absent for CSS-only decoration. */
  entry?: string;
  /** Browser realm. During the release train, an omitted value on an entry means `inPage`. */
  realm?: ClientRealm;
  /** `./dist/client/styles/<name>.css`, in injection order. */
  styles?: string[];
  /** `./dist/client/assets/<path>`. */
  assets?: string[];
  /** sha384 of every file above, keyed by its path: `sha384-<base64>`. */
  integrity: Record<string, string>;
  /** {@link CLIENT_API_VERSION} the bundle was built against. */
  apiVersion: number;
}

/** The client API version the host provides (`@capybara-hq/plugin-client` carries the same number). */
export const CLIENT_API_VERSION = 1;

/** Limits of client code (client extensions spec §4.1, §10). */
export const CLIENT_LIMITS = {
  entryBytes: 1048576,
  styleFiles: 8,
  styleBytes: 262144,
  assetFiles: 64,
  assetBytes: 2097152,
  totalBytes: 8388608,
  loadTimeoutMs: 10000,
  pendingMs: 1500,
  crashBudget: 3,
} as const;

/** Allowed asset extensions and the content type each is served with. */
export const CLIENT_ASSET_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
};

export const CLIENT_ENTRY_PATH = "./dist/client/client.mjs";
const STYLE_RE = /^\.\/dist\/client\/styles\/[A-Za-z0-9][A-Za-z0-9._-]*\.css$/;
const ASSET_PREFIX = "./dist/client/assets/";
/** One segment of an asset path: URL-safe characters only (the kernel's delivery key charset). */
const ASSET_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const INTEGRITY_RE = /^sha384-[A-Za-z0-9+/]{64}$/;

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

function validateClientRealm(o: Record<string, unknown>, errs: string[]): void {
  if (o.realm === undefined) {
    if (o.entry !== undefined) errs.push("client.realm is required with a browser entry");
  } else if (o.entry === undefined) {
    errs.push("client.realm requires a browser entry");
  } else if (o.realm !== "isolated" && o.realm !== "inPage") {
    errs.push("client.realm must be isolated or inPage");
  }
}

function validateClientStyles(styles: unknown, listed: string[], errs: string[]): number {
  if (styles === undefined) return 0;
  if (!isStringArray(styles)) {
    errs.push("client.styles must be an array of strings");
    return 0;
  }
  if (styles.length > CLIENT_LIMITS.styleFiles) {
    errs.push(`client.styles has ${styles.length} files; the limit is ${CLIENT_LIMITS.styleFiles}`);
  }
  for (const p of styles) {
    if (!STYLE_RE.test(p)) {
      errs.push(`client.styles: ${p} must be ./dist/client/styles/<name>.css`);
    } else if (listed.includes(p)) errs.push(`client.styles: duplicate ${p}`);
    else listed.push(p);
  }
  return styles.length;
}

function validateAssetPath(p: string, listed: string[], errs: string[]): void {
  const rest = p.startsWith(ASSET_PREFIX) ? p.slice(ASSET_PREFIX.length) : null;
  if (rest === null || !isSafePackagePath(rest)) {
    errs.push(`client.assets: ${p} must be a safe path under ${ASSET_PREFIX}`);
    return;
  }
  // the kernel looks a file up by its exact key, never decoding the URL (`%2e%2e` names no
  // file there), so every segment uses the URL-safe characters only
  if (!rest.split("/").every((seg) => ASSET_SEGMENT_RE.test(seg))) {
    errs.push(`client.assets: ${p} must use letters, digits, . _ - in each path segment`);
    return;
  }
  const name = rest.slice(rest.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot === 0) {
    errs.push(`client.assets: ${p} needs a file name before the extension`);
    return;
  }
  const ext = dot < 0 ? "" : name.slice(dot).toLowerCase();
  if (!Object.hasOwn(CLIENT_ASSET_TYPES, ext)) {
    errs.push(
      `client.assets: ${p} has an unsupported type; allowed: ${Object.keys(CLIENT_ASSET_TYPES).join(" ")}`,
    );
  } else if (listed.includes(p)) errs.push(`client.assets: duplicate ${p}`);
  else listed.push(p);
}

function validateClientAssets(assets: unknown, listed: string[], errs: string[]): void {
  if (assets === undefined) return;
  if (!isStringArray(assets)) {
    errs.push("client.assets must be an array of strings");
    return;
  }
  if (assets.length > CLIENT_LIMITS.assetFiles) {
    errs.push(`client.assets has ${assets.length} files; the limit is ${CLIENT_LIMITS.assetFiles}`);
  }
  for (const p of assets) validateAssetPath(p, listed, errs);
}

function validateClientIntegrity(integ: unknown, listed: readonly string[], errs: string[]): void {
  if (integ === null || typeof integ !== "object" || Array.isArray(integ)) {
    errs.push("client.integrity must be an object");
    return;
  }
  const map = integ as Record<string, unknown>;
  for (const p of listed) {
    const v = map[p];
    if (v === undefined) errs.push(`client.integrity: missing entry for ${p}`);
    else if (typeof v !== "string" || !INTEGRITY_RE.test(v)) {
      errs.push(`client.integrity: ${p} must be sha384-<base64>`);
    }
  }
  for (const p of Object.keys(map)) {
    if (!listed.includes(p)) errs.push(`client.integrity: ${p} is not a listed file`);
  }
}

/** Checks a client section (`parsePluginManifest` and the packer use it); returns the problems. */
export function validateClientSection(s: unknown): string[] {
  if (s === null || typeof s !== "object" || Array.isArray(s)) return ["client must be an object"];
  const o = s as Record<string, unknown>;
  const errs: string[] = [];
  for (const k of Object.keys(o)) {
    if (!["entry", "realm", "styles", "assets", "integrity", "apiVersion"].includes(k)) {
      errs.push(`client.${k} is not a known field`);
    }
  }
  const listed: string[] = [];
  if (o.entry !== undefined) {
    if (o.entry !== CLIENT_ENTRY_PATH) errs.push(`client.entry must be ${CLIENT_ENTRY_PATH}`);
    else listed.push(o.entry);
  }
  validateClientRealm(o, errs);
  const styleCount = validateClientStyles(o.styles, listed, errs);
  validateClientAssets(o.assets, listed, errs);
  if (o.entry === undefined && styleCount === 0) {
    errs.push("client needs an entry or at least one style file");
  }
  validateClientIntegrity(o.integrity, listed, errs);
  if (typeof o.apiVersion !== "number" || !Number.isInteger(o.apiVersion) || o.apiVersion < 1) {
    errs.push("client.apiVersion must be a positive integer");
  }
  return errs;
}
