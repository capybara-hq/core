/** The roots inside the sandbox the model may access. */
export const SANDBOX_ROOTS = ["/workspace", "/skills", "/tmp"] as const;

const MAX_PATH_LENGTH = 4096;

/** The absolute roots inside one instance (a device may place them anywhere on its host). */
export interface SandboxRoots {
  workspace: string;
  skills: string;
  tmp: string;
}

/** The roots every container-like provider uses; the same paths as {@link SANDBOX_ROOTS}. */
export const DEFAULT_SANDBOX_ROOTS: Readonly<SandboxRoots> = Object.freeze({
  workspace: "/workspace",
  skills: "/skills",
  tmp: "/tmp",
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what must be blocked
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * The most entries a `list` may ask for and its result may carry ({@link DeviceProvider.list}):
 * part of the provider contract, which the device protocol's `list` op also honors.
 */
export const MAX_DEVICE_LIST_ENTRIES = 1000;

/** The longest project name, in UTF-16 code units. */
export const MAX_DEVICE_PROJECT_NAME_LENGTH = 64;

/** The most candidates a `scan` answers ({@link DeviceProvider.scan}). */
export const MAX_DEVICE_SCAN_RESULTS = 50;

/**
 * Directory names a `scan` never enters, at any depth ({@link DeviceProvider.scan}): dependency
 * trees, not projects. Every provider skips exactly these.
 */
export const DEVICE_SCAN_SKIPPED_DIRS: readonly string[] = Object.freeze(["node_modules"]);

/**
 * Directory names a `scan` does not enter directly under its `base` ({@link DeviceProvider.scan}):
 * the owner's macOS `Library` (app data, huge, partly privacy-protected) is not where projects
 * live. Every provider skips exactly these.
 */
export const DEVICE_SCAN_SKIPPED_BASE_DIRS: readonly string[] = Object.freeze(["Library"]);

/** How far below its base a `scan` looks: the base's children and their children. */
export const MAX_DEVICE_SCAN_DEPTH = 2;

/**
 * The most directories one `scan` visits (reads the entries of), its `base` included
 * ({@link DeviceProvider.scan}): breadth-first, each level in code-unit order of path.
 */
export const MAX_DEVICE_SCAN_DIRS = 500;

/**
 * Whether `v` is a valid project name (a project's identity on its device, and a `scan`
 * candidate's `suggestedName`): non-empty, at most {@link MAX_DEVICE_PROJECT_NAME_LENGTH} UTF-16
 * code units, not `.` or `..`, no `/`, no control characters, and no leading or trailing
 * whitespace.
 */
export function isDeviceProjectName(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v !== "" &&
    v !== "." &&
    v !== ".." &&
    v.length <= MAX_DEVICE_PROJECT_NAME_LENGTH &&
    !CONTROL.test(v) &&
    !v.includes("/") &&
    !/^\s|\s$/.test(v)
  );
}

/**
 * The root-independent checks of a path inside an instance (non-empty, at most 4096 characters, no
 * control characters or backslashes, absolute, no empty or `..` segments); returns the errors,
 * empty when valid. {@link validateSandboxPath} adds root membership.
 */
export function validateSandboxPathShape(p: string): string[] {
  if (typeof p !== "string" || p.length === 0) return ["path must be a non-empty string"];
  if (p.length > MAX_PATH_LENGTH) return [`path must be at most ${MAX_PATH_LENGTH} characters`];
  if (CONTROL.test(p)) return ["path must not contain control characters"];
  if (p.includes("\\")) return ["path must not contain backslashes"];
  if (!p.startsWith("/")) return ["path must be absolute"];
  if (p.includes("//")) return ["path must not contain empty segments"];
  for (const seg of p.split("/")) {
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      // invalid percent-encoding is taken literally
    }
    if (seg === ".." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return ["path must not contain '..' segments"];
    }
  }
  return [];
}

/** A structural error after which {@link validateSandboxPath} stops (before the root check). */
const STOPS = new Set([
  "path must be a non-empty string",
  `path must be at most ${MAX_PATH_LENGTH} characters`,
  "path must not contain control characters",
  "path must not contain backslashes",
  "path must be absolute",
  "path must not contain empty segments",
]);

/**
 * Checks a path inside an instance; returns the errors, empty when valid: the
 * {@link validateSandboxPathShape} checks, then root membership. `roots`: the instance's roots
 * ({@link rootsOf}); absent means {@link SANDBOX_ROOTS}. The path must be one of them or under one.
 */
export function validateSandboxPath(p: string, roots?: SandboxRoots): string[] {
  const errors = validateSandboxPathShape(p);
  if (errors.some((e) => STOPS.has(e))) return errors;
  const allowed: readonly string[] =
    roots === undefined ? SANDBOX_ROOTS : [roots.workspace, roots.skills, roots.tmp];
  if (!allowed.some((r) => p === r || p.startsWith(`${r}/`))) {
    errors.push(`path must be under ${allowed.join(", ")}`);
  }
  return errors;
}
