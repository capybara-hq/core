// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Claude Code variables such as ${CLAUDE_PLUGIN_ROOT} are plain text here
import { PluginPackageError } from "../../catalog/plugin-package.js";
import {
  CLAUDE_PLUGIN_FILE,
  CLAUDE_STRICT_COMPONENT_KEYS,
  type ClaudeEntryOverlay,
  type JsonRead,
  readJsonFile,
  showName,
} from "../manifest.js";
import { item, type TranslationItem } from "../report.js";

export const HOOKS_FILE = "hooks/hooks.json";
export const MCP_FILE = ".mcp.json";
export const MAX_HOOK_ITEMS = 100;

/**
 * Most distinct entries one component key takes over all its declarations (plugin.json and the
 * marketplace entry); the rest are counted in one "too many paths" item. Bounds the work a hostile
 * manifest can cause (each path may read and parse a file).
 */
export const MAX_DECLARED_PATHS = 100;

/** Top-level `plugin.json` keys this reader knows; any other key is "unknown_field". */
export const MAPPED_KEYS = new Set([
  "$schema",
  "name",
  "version",
  "description",
  "displayName",
  "author",
  "license",
  "homepage",
  "repository",
  "keywords",
  "dependencies",
  "skills",
  "commands",
  "agents",
  "hooks",
  "mcpServers",
  "types",
]);

/** Keys that mean nothing to Capybara (spec §8.3 "not applicable"). */
export const NOT_APPLICABLE_KEYS = [
  "lspServers",
  "outputStyles",
  "themes",
  "monitors",
  "workflows",
  "userConfig",
  "channels",
  "settings",
  "defaultEnabled",
  "metadata",
  "icon",
  "documentationUrl",
  "supportUrl",
  "privacyPolicyUrl",
  "termsOfServiceUrl",
] as const;

/** Default files and directories that mean nothing to Capybara. */
export const NOT_APPLICABLE_FILES = [
  ".lsp.json",
  "output-styles/",
  "themes/",
  "monitors/",
  "workflows/",
  "bin/",
  "settings.json",
] as const;

/** Manifests and directories of other agent harnesses at the root (besides `.<x>-plugin/`). */
export const OTHER_HARNESS = [".agents/", ".opencode/", ".pi/", "gemini-extension.json"] as const;

/**
 * Root entries a root SKILL.md does not take with it (spec §8.3): every harness manifest directory
 * (`.<x>-plugin/`, including Claude's and Capybara's), `.capybara-generated/`, git files, the other
 * component directories and files, package.json and the license. The not-applicable files, the
 * other harnesses' entries and the other skill directories are excluded where the set is built.
 */
export const ROOT_SKILL_EXCLUDE =
  /^(?:\.[^/]+-plugin\/|\.capybara-generated\/|\.git|hooks\/|commands\/|agents\/|skills\/|\.mcp\.json$|\.lsp\.json$|package\.json$|LICEN[CS]E)/;

/** Top directories no skill may live in: the manifests and the generated templates. */
export const RESERVED_SKILL_TOPS = new Set([
  ".capybara-plugin",
  ".capybara-generated",
  ".claude-plugin",
]);

export const RESTRICTION_KEYS = ["allowed-tools", "disallowed-tools", "model", "effort"] as const;

/** Claude Code's built-in sub-agent types a forked skill may name (run as general-purpose). */
export const BUILTIN_AGENT_TYPES = new Set(["general-purpose", "Explore", "Plan"]);

export const CLAUDE_VARIABLES = [
  "${CLAUDE_PLUGIN_ROOT}",
  "${CLAUDE_PLUGIN_DATA}",
  "${CLAUDE_PROJECT_DIR}",
  "${user_config.",
] as const;

/**
 * Claude Code's `@path` file references (`@src/a.ts`, `(@README.md)`): an `@` at the start or after
 * whitespace or `(`, then a token with a `/` or a `.` inside. Mentions (`@team`) and e-mail
 * addresses are not references.
 */
export const FILE_REF_RE = /(?:^|[\s(])@([^\s`'"<>()[\]{},;]+)/g;
export const FILE_REFS_LISTED = 5;

/** One declaration of a component field: its value and where it was declared. */
export interface Decl {
  value: unknown;
  /** `.claude-plugin/plugin.json` or `marketplace entry <name>`. */
  where: string;
}

export interface PathLimiter {
  take(id: string | undefined): boolean;
  done(): void;
}

export interface TranslateContext {
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly keys: readonly string[];
  readonly items: TranslationItem[];
  readonly manifestMap: ReadonlyMap<string, unknown>;
  readonly overlayMap: ReadonlyMap<string, unknown> | undefined;
  readonly hasManifest: boolean;
  add(...it: TranslationItem[]): void;
  under(dir: string): string[];
  dirExists(dir: string): boolean;
  field(code: Parameters<typeof item>[0], key: string, detail?: Record<string, string>): void;
  wrongType(key: string, problem: string): void;
  limiter(key: string): PathLimiter;
  readJson(path: string, data: Uint8Array): JsonRead;
  decls(key: string): Decl[];
}

export function invalidManifest(issue: string): never {
  throw new PluginPackageError("catalog.invalid_manifest", [issue]);
}

export const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function createTranslateContext(
  files: ReadonlyMap<string, Uint8Array>,
  manifest: Record<string, unknown>,
  hasManifest: boolean,
  fallbackName: string,
  overlay: ClaudeEntryOverlay | undefined,
): TranslateContext {
  const items: TranslationItem[] = [];
  const keys = [...files.keys()].sort();
  const manifestMap = new Map<string, unknown>(Object.entries(manifest));
  const overlayMap =
    overlay !== undefined
      ? new Map<string, unknown>(Object.entries(overlay.components))
      : undefined;
  const entryWhere = `marketplace entry ${showName(fallbackName)}`;
  const jsonCache = new Map<string, JsonRead>();

  const add = (...it: TranslationItem[]) => {
    items.push(...it);
  };
  const field = (
    code: Parameters<typeof item>[0],
    key: string,
    detail?: Record<string, string>,
  ) => {
    add(item(code, "field", key, detail !== undefined ? { detail } : {}));
  };
  const wrongType = (key: string, problem: string) => field("unknown_field", key, { problem });

  return {
    files,
    keys,
    items,
    manifestMap,
    overlayMap,
    hasManifest,
    add,
    under: (dir) => (dir === "" ? [...keys] : keys.filter((p) => p.startsWith(`${dir}/`))),
    dirExists: (dir) => keys.some((p) => p.startsWith(`${dir}/`)),
    field,
    wrongType,
    limiter(key: string): PathLimiter {
      const seen = new Set<string>();
      let taken = 0;
      let more = 0;
      return {
        take(id: string | undefined): boolean {
          if (id !== undefined && seen.has(id)) return false;
          if (taken >= MAX_DECLARED_PATHS) {
            more++;
            return false;
          }
          if (id !== undefined) seen.add(id);
          taken++;
          return true;
        },
        done() {
          if (more > 0) {
            add(
              item("unknown_field", "field", key, { detail: { problem: "too many paths", more } }),
            );
          }
        },
      };
    },
    readJson(path: string, data: Uint8Array): JsonRead {
      let r = jsonCache.get(path);
      if (r === undefined) {
        r = readJsonFile(data);
        jsonCache.set(path, r);
      }
      return r;
    },
    decls(key: string): Decl[] {
      const out: Decl[] = [];
      const mv = manifestMap.get(key);
      if (mv !== undefined) out.push({ value: mv, where: CLAUDE_PLUGIN_FILE });
      const ev = overlayMap?.get(key);
      if (ev === undefined) return out;
      const strictKey = (CLAUDE_STRICT_COMPONENT_KEYS as readonly string[]).includes(key);
      if (!hasManifest || strictKey) out.push({ value: ev, where: entryWhere });
      return out;
    },
  };
}
