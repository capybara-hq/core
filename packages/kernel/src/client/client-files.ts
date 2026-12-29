import { createHash } from "node:crypto";
import {
  CLIENT_API_VERSION,
  CLIENT_ASSET_TYPES,
  CLIENT_ENTRY_PATH,
  CLIENT_LIMITS,
  clientCssProblem,
  ISOLATED_CLIENT_REALM_AVAILABLE,
  ORG_CLIENT_ACCENT_SELECTOR,
  type PluginClientSection,
  validateClientSection,
} from "@capybara-hq/plugin-sdk";
import { ApiError } from "../errors.js";

/**
 * The client files of a plugin package (client extensions spec §4.1, §9.1), checked against its
 * `extension.client` section: the import review and the store both run {@link checkClientFiles} on
 * the bytes they hold, so nothing reaches object storage, and no integrity reaches a browser, that
 * was not recomputed from the bytes.
 *
 * Files are known only by their manifest key (`./dist/client/<path>`): the object key and, later,
 * the delivery lookup use the exact key, never a decoded or joined path. Every segment of a key is
 * made of `[A-Za-z0-9._-]` only (no `%`, space, `?`, `#`, backslash or non-ASCII character, which a
 * browser would encode or split), is not `.` or `..`, and the file name has a stem: refused here
 * even when the SDK validator lets it through.
 */

/** The directory of client files inside the package (relative to the package root). */
export const CLIENT_DIR = "dist/client/";

const KEY_PREFIX = `./${CLIENT_DIR}`;

/** The object prefix of a build, relative to `deployment/`: `platform/client/<plugin>/<sha256>/`. */
export const clientBuildPrefix = (plugin: string, sha256: string) =>
  `platform/client/${plugin}/${sha256}/`;

/** The path of a manifest key inside `dist/client/` (`./dist/client/styles/a.css` -> `styles/a.css`). */
export const clientRelPath = (key: string) => key.slice(KEY_PREFIX.length);

/** The content type a client file is stored and served with (by its manifest key). */
export function clientContentType(key: string): string {
  if (key === CLIENT_ENTRY_PATH) return "text/javascript";
  if (key.endsWith(".css")) return "text/css";
  const dot = key.lastIndexOf(".");
  return CLIENT_ASSET_TYPES[key.slice(dot).toLowerCase()] ?? "application/octet-stream";
}

/** One checked client file. */
export interface CheckedClientFile {
  /** The manifest key (`./dist/client/...`). */
  key: string;
  data: Uint8Array;
  size: number;
  /** `sha384-<base64>`, equal to the section's value. */
  integrity: string;
}

/** The checked client files of a section, in section order (entry, styles, assets). */
export interface CheckedClient {
  files: CheckedClientFile[];
  total: number;
}

const invalid = (file: string, reason: string) =>
  new ApiError("client.invalid", `The plugin's client file ${file} is invalid: ${reason}`, [
    { file, reason },
  ]);

/** One segment of a client file key: plain characters only (no decoding is ever needed). */
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/** Why a manifest key cannot be stored and looked up by its exact spelling, or undefined. */
function keyProblem(key: string): string | undefined {
  if (!key.startsWith(KEY_PREFIX)) return `it must be under ${KEY_PREFIX}`;
  const segs = clientRelPath(key).split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) {
    return "the path has an empty, . or .. segment";
  }
  if (!segs.every((s) => SEGMENT_RE.test(s))) {
    return "the path may use only letters, digits, . _ - and / (no %, spaces, ? or #)";
  }
  const name = segs[segs.length - 1] as string;
  if (name.lastIndexOf(".") <= 0) return "the file name has an empty stem or no extension";
  return undefined;
}

const sha384 = (data: Uint8Array) => `sha384-${createHash("sha384").update(data).digest("base64")}`;

const utf8 = (data: Uint8Array): string | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
};

/**
 * The design shell gives an org stylesheet one empty, non-interactive accent at fixed size.
 * Admit only that literal selector and passive background declarations. In particular, the
 * stylesheet cannot target a dialog, create text or move the accent over a control.
 * Asset paths come from the validated manifest and are relative to the assets directory.
 */
export function orgAccentStylesheet(css: string, assets: ReadonlySet<string>): boolean {
  const rule = /^@layer extensions \{([^{}]*)\{([^{}]*)\}\s*\}\s*$/.exec(css);
  const declarations = rule?.[2];
  if (rule?.[1]?.trim() !== ORG_CLIENT_ACCENT_SELECTOR || declarations === undefined) return false;
  return declarations.split(";").every((declaration) => {
    const value = declaration.trim();
    if (
      value === "" ||
      /^background-color\s*:\s*(?:transparent|#(?:[a-f0-9]{3,4}|[a-f0-9]{6}|[a-f0-9]{8}))$/i.test(
        value,
      ) ||
      /^background-image\s*:\s*none$/i.test(value)
    ) {
      return true;
    }
    const asset = /^background-image\s*:\s*url\(\.\.\/assets\/([a-z0-9._/-]+)\)$/i.exec(value)?.[1];
    return asset !== undefined && assets.has(asset);
  });
}

/**
 * Checks the client files of a package against its section and returns them. `files` holds the
 * package's files keyed by their path relative to the package root (`dist/client/client.mjs`);
 * files outside `dist/client/` are ignored. Refuses the whole package with:
 * - `client.invalid` (details `[{ file, reason }]`): the section fails `validateClientSection`
 *   (file `plugin.json`), a key cannot be looked up exactly, a listed file is missing, a file
 *   under `dist/client/` is not listed, a size limit is exceeded, or a stylesheet fails the CSS
 *   check (`clientCssProblem` from `@capybara-hq/plugin-sdk`);
 * - `client.integrity_mismatch` (details `[{ file }]`): a file's sha384 is not the section's;
 * - `client.api_unsupported` (details `[{ apiVersion, supported }]`): the section's `apiVersion`
 *   is newer than the kernel's `CLIENT_API_VERSION` (the host could not run it).
 */
function clientFileLimit(
  key: string,
  entry: string | undefined,
  styles: readonly string[],
): number {
  if (key === entry) return CLIENT_LIMITS.entryBytes;
  if (styles.includes(key)) return CLIENT_LIMITS.styleBytes;
  return CLIENT_LIMITS.assetBytes;
}

function checkClientFile(
  key: string,
  section: PluginClientSection,
  styles: readonly string[],
  assetPaths: ReadonlySet<string>,
  files: ReadonlyMap<string, Uint8Array>,
  orgOwned: boolean,
): CheckedClientFile {
  const data = files.get(key.slice(2));
  if (data === undefined) throw invalid(key, "the file is missing from the package");
  const size = data.byteLength;
  const limit = clientFileLimit(key, section.entry, styles);
  if (size > limit) throw invalid(key, `the file is ${size} bytes; the limit is ${limit}`);
  const integrity = sha384(data);
  if (integrity !== section.integrity[key]) {
    throw new ApiError(
      "client.integrity_mismatch",
      `The plugin's client file ${key} does not match the integrity recorded in its plugin.json`,
      [{ file: key }],
    );
  }
  if (styles.includes(key)) {
    const css = utf8(data);
    if (css === undefined) throw invalid(key, "the stylesheet is not valid UTF-8 text");
    const problem = clientCssProblem(css, assetPaths);
    if (problem !== undefined) throw invalid(key, problem);
    if (orgOwned && !orgAccentStylesheet(css, assetPaths)) {
      throw invalid(
        key,
        'an organization stylesheet may only set the background color or an asset image on [data-part="org-style-accent"]',
      );
    }
  }
  return { key, data, size, integrity };
}

export function checkClientFiles(
  section: PluginClientSection,
  files: ReadonlyMap<string, Uint8Array>,
  { orgOwned = false }: { orgOwned?: boolean } = {},
): CheckedClient {
  const sectionIssues = validateClientSection(section);
  if (sectionIssues.length > 0) {
    throw invalid("plugin.json", sectionIssues[0] as string);
  }
  // validateClientSection requires a realm exactly when there is a browser entry
  if (section.realm === "isolated" && !ISOLATED_CLIENT_REALM_AVAILABLE) {
    throw invalid("plugin.json", "the isolated browser realm needs the remote-rendering host");
  }
  if (section.apiVersion > CLIENT_API_VERSION) {
    throw new ApiError(
      "client.api_unsupported",
      `The plugin's client code was built for client API ${section.apiVersion}; this deployment ` +
        `supports ${CLIENT_API_VERSION}. Upgrade the platform, or build the plugin against ` +
        `@capybara-hq/plugin-client for client API ${CLIENT_API_VERSION}.`,
      [{ apiVersion: section.apiVersion, supported: CLIENT_API_VERSION }],
    );
  }
  const styles = section.styles ?? [];
  const keys = [
    ...(section.entry !== undefined ? [section.entry] : []),
    ...styles,
    ...(section.assets ?? []),
  ];
  for (const key of keys) {
    const problem = keyProblem(key);
    if (problem !== undefined) throw invalid(key, problem);
  }
  const listed = new Set(keys);
  // the URLs a stylesheet may use: ../assets/<path> of a listed asset
  const assetPaths = new Set(
    (section.assets ?? []).map((k) => k.slice(`${KEY_PREFIX}assets/`.length)),
  );
  for (const path of [...files.keys()].sort()) {
    if (path.startsWith(CLIENT_DIR) && !listed.has(`./${path}`)) {
      throw invalid(`./${path}`, "the file is not listed in the plugin's client section");
    }
  }
  const out: CheckedClientFile[] = [];
  let total = 0;
  for (const key of keys) {
    const checked = checkClientFile(key, section, styles, assetPaths, files, orgOwned);
    total += checked.size;
    out.push(checked);
  }
  if (total > CLIENT_LIMITS.totalBytes) {
    throw invalid(
      "plugin.json",
      `the client files are ${total} bytes in total; the limit is ${CLIENT_LIMITS.totalBytes}`,
    );
  }
  return { files: out, total };
}
