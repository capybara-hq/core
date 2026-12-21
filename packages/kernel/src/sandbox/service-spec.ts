import {
  DEVICE_SERVICE_FILES_MAX_BYTES,
  DEVICE_SERVICE_ID_RE,
  DeviceAccessError,
  type DeviceServiceSpec,
} from "@capybara-hq/plugin-sdk";

/**
 * The service spec rules (browser use spec §5), kept apart from DeviceServices so the dial-in
 * relay's schemas check a host-built service body against the same rules without importing it.
 */

/** The most files and env variables a service spec carries. */
export const SERVICE_SPEC_MAX_FILES = 4096;
export const SERVICE_SPEC_MAX_ENV = 1024;

const RESERVED_ENV =
  /^(NODE_.*|PATH|SSL_CERT_FILE|SSL_CERT_DIR|OPENSSL_CONF|OPENSSL_ENGINES|LD_.*|DYLD_.*|CAPYBARA_.*|(HTTPS?|NO|ALL|FTP)_PROXY)$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Why a service file path is refused, or null: relative, plain segments only. */
export function servicePathIssue(path: string): string | null {
  if (path === "") return "is empty";
  if (path.includes("\0")) return "contains NUL";
  if (path.includes("\\")) return "contains a backslash";
  if (path.startsWith("/")) return "is absolute";
  for (const seg of path.split("/")) {
    if (seg === "") return "has an empty segment";
    if (seg === "." || seg === "..") return `has a "${seg}" segment`;
  }
  return null;
}

/** The parts of a spec the rules read (a relay body carries its files as base64 text). */
export type CheckedServiceSpec = Pick<DeviceServiceSpec, "name" | "entry" | "args" | "env"> & {
  files?: Readonly<Record<string, unknown>>;
};

/**
 * Why a service spec is refused, or null (browser use spec §5): a valid service id; `entry` and every
 * `files` key relative inside the state directory (no absolute path, no `.` / `..` / empty
 * segment, no backslash, no NUL); `entry` one of the files; no env variable that changes what
 * runs or that the provider sets (`NODE_*`, `PATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`,
 * `OPENSSL_CONF`, `OPENSSL_ENGINES`, `LD_*`, `DYLD_*`, `CAPYBARA_*`, proxy variables), no NUL in
 * a value. So the reviewed command is the one that runs.
 */
export function serviceSpecIssue(spec: CheckedServiceSpec): string | null {
  if (typeof spec?.name !== "string" || !DEVICE_SERVICE_ID_RE.test(spec.name))
    return `the service id ${JSON.stringify(spec?.name)} must be <extension>.<name> (${DEVICE_SERVICE_ID_RE})`;
  if (typeof spec.entry !== "string") return "entry must be a string";
  const files = spec.files ?? {};
  if (Object.keys(files).length > SERVICE_SPEC_MAX_FILES)
    return `a service carries at most ${SERVICE_SPEC_MAX_FILES} files`;
  if (Object.keys(spec.env ?? {}).length > SERVICE_SPEC_MAX_ENV)
    return `a service sets at most ${SERVICE_SPEC_MAX_ENV} env variables`;
  for (const key of Object.keys(files)) {
    const why = servicePathIssue(key);
    if (why !== null) return `the file path ${JSON.stringify(key)} ${why}`;
  }
  const entryWhy = servicePathIssue(spec.entry);
  if (entryWhy !== null) return `the entry ${JSON.stringify(spec.entry)} ${entryWhy}`;
  if (!Object.hasOwn(files, spec.entry))
    return `the entry ${JSON.stringify(spec.entry)} is not one of the files`;
  if (!Array.isArray(spec.args) || spec.args.some((a) => typeof a !== "string" || a.includes("\0")))
    return "args must be strings without NUL";
  for (const [k, v] of Object.entries(spec.env ?? {})) {
    if (!ENV_NAME.test(k)) return `the env variable name ${JSON.stringify(k)} is not valid`;
    if (RESERVED_ENV.test(k))
      return `the env variable ${k} may not be set: it changes what runs, or the provider sets it`;
    if (typeof v !== "string" || v.includes("\0"))
      return `the env variable ${k} must be a string without NUL`;
  }
  return null;
}

/** Check raw file bytes before the child allocates an upload or the host dispatches the service. */
export function serviceFileBytes(files: DeviceServiceSpec["files"]): number {
  let total = 0;
  for (const bytes of Object.values(files)) {
    if (!(bytes instanceof Uint8Array))
      throw new DeviceAccessError("invalid_request", "Every service file must be a Uint8Array");
    total += bytes.byteLength;
  }
  if (total > DEVICE_SERVICE_FILES_MAX_BYTES)
    throw new DeviceAccessError(
      "invalid_request",
      `Service files total ${total} bytes. Reduce the combined file size to ${DEVICE_SERVICE_FILES_MAX_BYTES} bytes or less.`,
    );
  return total;
}

/** Validate the spec shape and the combined size of the service files. */
export function assertServiceSpec(spec: DeviceServiceSpec): void {
  const why = serviceSpecIssue(spec);
  if (why !== null) throw new TypeError(`Invalid device service spec: ${why}.`);
  serviceFileBytes(spec.files);
}
