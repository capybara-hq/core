import type { Node, ParsedFile } from "../source.js";

export const KC_RULES = [
  "kc-transaction",
  "kc-lock",
  "kc-queue",
  "kc-wiring",
  "kc-late-binding",
  "kc-inject",
  "kc-cron",
  "kc-decorator-host",
  "kc-zod-pipe",
  "kc-facade",
  "kc-legacy",
  "kc-config",
  "kc-cache",
  "kc-rate-limit",
  "kc-health",
  "kc-logger",
  "kc-process",
  "kc-ported-header",
  "kc-lock-in-tx",
  "kc-side-effect-in-tx",
  "kc-worker-only",
  "kc-enqueue-via-outbox",
  "kc-after-commit-hint",
  "kc-global-fetch",
] as const;

export type KcRule = (typeof KC_RULES)[number];

/**
 * A permanent exception: `path` (a file, or a directory ending in `/`), optionally only inside the
 * class, function or method `within`, and only for the finding whose message starts with `what`
 * (one entry of a list, say).
 */
export interface KcException {
  rule: KcRule;
  path: string;
  within?: string;
  what?: string;
  reason: string;
}

/** A token one module may provide with `useFactory` / `useValue` (not a domain class). */
export interface KcFactoryAllowance {
  /** The token's identifier, exactly. */
  token: string;
  /** The module file that provides it (the allowance covers no other file). */
  path: string;
  reason: string;
}

export interface KcOptions {
  exceptions?: readonly KcException[];
  /** Defaults to {@link KC_ALLOWED_FACTORY_TOKENS}. */
  factoryTokens?: readonly KcFactoryAllowance[];
}

export interface Hit {
  rule: KcRule;
  rel: string;
  line: number;
  message: string;
  within: string[];
}

export interface FileInfo {
  rel: string;
  /** Path below `packages/kernel/src/`, or undefined outside the kernel source. */
  k: string | undefined;
  /** A non-test file of {@link WIRING_ROOTS}. */
  wiring: boolean;
  parsed: ParsedFile;
}

export interface Known {
  /** `@Injectable` classes and every class whose name ends with `Service`, by name. */
  providers: Set<string>;
  /** `class X extends createZodDto(...)`. */
  dtos: Set<string>;
  /** class -> methods decorated `@WithLock` / `@LockedCron`. */
  locked: Map<string, Set<string>>;
}

export interface FactoryTracker {
  tokens: readonly KcFactoryAllowance[];
  used: Set<KcFactoryAllowance>;
}

export type HitReporter = (
  rule: KcRule,
  at: Node | number,
  anc: readonly Node[],
  message?: string,
) => void;

/** A declared name: in a scanned file (`f`), or imported from outside the scanned files (`source`). */
export interface Sym {
  name: string;
  f?: FileInfo;
  source?: unknown;
  /** A default import from outside the scanned files: `name` is the local name. */
  isDefault?: boolean;
}

/** What a file imports and exports, and the names it declares. */
export interface FileNames {
  /** Import locals -> the imported name (`default` for a default import) and the source. */
  imports: Map<string, { imported: string; source: unknown }>;
  /** Namespace import locals (`import * as ns`) -> the source. */
  namespaces: Map<string, unknown>;
  /** Exported names -> the local (or, with `source`, the re-exported) name. */
  exports: Map<string, { local: string; source?: unknown }>;
  /** Sources of `export * from`. */
  stars: unknown[];
  declared: Set<string>;
  /** Every value a name is given anywhere in the file (`const x = ...`, `x = ...`), unwrapped. */
  inits: Map<string, Node[]>;
  /** Function declarations, by name. */
  functions: Map<string, Node>;
}

/** A module definition: an `@Module({ ... })` argument or a dynamic module object `{ module: X, ... }`. */
export interface ModuleDef {
  object: Node;
  name: string;
  f: FileInfo;
  /** The ancestors of `object`, outermost first. */
  anc: Node[];
}

/** What a provider list holds: classes by their declared names, or something not visible statically. */
export type ProviderEntry =
  | { kind: "class"; names: string[]; f: FileInfo; node: Node }
  | { kind: "unknown"; f: FileInfo; node: Node; what: string };
