import {
  isDeviceProjectName,
  MAX_DEVICE_PROJECT_NAME_LENGTH,
  SANDBOX_TAG_RE,
  type SandboxLimits,
  type SandboxRoots,
  validateSandboxPathShape,
} from "../device-provider.js";
import {
  type MachineConsent,
  type OperationRules,
  parseMachineConsent,
  parseOperationRules,
} from "../device-rules.js";
import { DeviceProtocolError } from "./types.js";

/** The most tags one `kill` names. */
const MAX_KILL_TAGS = 1000;

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  if (typeof v !== "string") throw new DeviceProtocolError(`field "${k}" must be a string`);
  return v;
}

export function posInt(o: Record<string, unknown>, k: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
    throw new DeviceProtocolError(`field "${k}" must be a positive integer`);
  }
  return v;
}

export function boundedInt(
  o: Record<string, unknown>,
  k: string,
  min: number,
  max: number,
): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) {
    throw new DeviceProtocolError(`field "${k}" must be an integer from ${min} to ${max}`);
  }
  return v;
}

export function nonNegativeInt(o: Record<string, unknown>, k: string): number {
  return boundedInt(o, k, 0, Number.MAX_SAFE_INTEGER);
}

export function obj(v: unknown, what: string): Record<string, unknown> {
  if (!isRecord(v)) throw new DeviceProtocolError(`${what} must be an object`);
  return v;
}

export function bool(o: Record<string, unknown>, k: string): boolean {
  const v = o[k];
  if (typeof v !== "boolean") throw new DeviceProtocolError(`field "${k}" must be a boolean`);
  return v;
}

export function num(o: Record<string, unknown>, k: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new DeviceProtocolError(`field "${k}" must be a number`);
  }
  return v;
}

export function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new DeviceProtocolError(`Unknown field ${key}`);
}

export function string(value: unknown, max = 128): string {
  if (typeof value !== "string" || !value.length || value.length > max)
    throw new DeviceProtocolError("Expected a bounded nonempty string");
  return value;
}

export function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
}

/** A tag field ({@link SANDBOX_TAG_RE}), named by `what` in the message. */
export function tag(v: unknown, what: string): string {
  if (typeof v !== "string" || !SANDBOX_TAG_RE.test(v))
    throw new DeviceProtocolError(`${what} must be 1 to 64 lowercase letters, digits or hyphens`);
  return v;
}

/** A list of tags, at most {@link MAX_KILL_TAGS}. */
export function tags(o: Record<string, unknown>, k: string): string[] {
  return boundedArray(o[k], k, MAX_KILL_TAGS, "tags").map((t, i) => tag(t, `field "${k}[${i}]"`));
}

/** A `TypeError` from an SDK parser turned into a protocol error. */
export function wire<T>(parse: () => T): T {
  try {
    return parse();
  } catch (e) {
    if (e instanceof TypeError) throw new DeviceProtocolError(e.message);
    throw e;
  }
}

/** The lifecycle `limits`: resources only. Unknown keys (a stale `network`) are refused. */
export function parseLimits(v: unknown): SandboxLimits {
  const o = obj(v, 'field "limits"');
  keys(o, ["cpu", "memoryMb", "diskMb", "maxCommandSeconds"]);
  return {
    cpu: num(o, "cpu"),
    memoryMb: num(o, "memoryMb"),
    diskMb: num(o, "diskMb"),
    maxCommandSeconds: num(o, "maxCommandSeconds"),
  };
}

export function parseRoots(v: unknown): SandboxRoots {
  if (!isRecord(v)) throw new DeviceProtocolError('field "roots" must be an object');
  const roots = {} as Record<string, string>;
  for (const k of ["workspace", "skills", "tmp"] as const) {
    const p = str(v, k);
    if (!p.startsWith("/")) {
      throw new DeviceProtocolError(`root "${k}" must be an absolute path`);
    }
    // the kernel builds paths as `${root}/…` and checks membership by prefix: a root must be a
    // clean absolute directory path
    const shape = validateSandboxPathShape(p);
    if (shape.length > 0) throw new DeviceProtocolError(`root "${k}": ${shape.join("; ")}`);
    if (p.endsWith("/")) {
      throw new DeviceProtocolError(`root "${k}" must not end with a slash`);
    }
    roots[k] = p;
  }
  return roots as unknown as SandboxRoots;
}

/** A bounded array field of a request or result, refused when it is longer than `max`. */
export function boundedArray(v: unknown, label: string, max: number, what: string): unknown[] {
  if (!Array.isArray(v)) {
    throw new DeviceProtocolError(`field "${label}" must be an array of ${what}`);
  }
  if (v.length > max) {
    throw new DeviceProtocolError(`field "${label}" must have at most ${max} entries`);
  }
  return v;
}

/** A project name field (see {@link isDeviceProjectName}), named by `what` in the message. */
export function projectName(v: unknown, what: string): string {
  if (!isDeviceProjectName(v)) {
    throw new DeviceProtocolError(
      `${what} must be a non-empty name of at most ${MAX_DEVICE_PROJECT_NAME_LENGTH} UTF-16 code units, not "." or "..", without "/", control characters or leading or trailing whitespace`,
    );
  }
  return v;
}

/** An absolute path field ({@link validateSandboxPathShape}), named by `what` in the message. */
export function absolutePath(v: unknown, what: string): string {
  if (typeof v !== "string") throw new DeviceProtocolError(`${what} must be a string`);
  const problems = validateSandboxPathShape(v);
  if (problems.length > 0) throw new DeviceProtocolError(`${what}: ${problems.join("; ")}`);
  return v;
}

/**
 * The rules of a work request. A device with an owner works only under write roots (instance
 * write roots would mean the whole machine) and keeps the public network open, never an allowlist.
 */
export function ownerRules(
  v: unknown,
  op: "create" | "resume" | "service.ensure" | "readFile" | "writeFile" | "stat",
): OperationRules {
  if (v === undefined) throw new DeviceProtocolError("A work request must carry its rules");
  const rules = wire(() => parseOperationRules(v));
  checkOwnerRules(rules);
  if (rules.outsideSandbox) throw new DeviceProtocolError(`${op} cannot carry outsideSandbox`);
  return rules;
}

/**
 * Validates the rules in the machine's flat `service.ensure` body. A service has the instance's
 * network baseline only. Separately call `parseServicePlacement(body.placement, { host,
 * ifRunning })` on the flat fields. Keep the kernel placement outside `spec` and `rules`.
 */
export function parseDeviceServiceRules(value: unknown): OperationRules {
  return ownerRules(value, "service.ensure");
}

export function checkOwnerRules(rules: OperationRules): void {
  if (rules.writeRoots === "instance")
    throw new DeviceProtocolError("A device with an owner takes write roots, never the instance");
  if (rules.publicNetwork !== "open")
    throw new DeviceProtocolError("A device with an owner keeps the public network open");
}

/**
 * Padded standard base64: whole quartets of `A-Z a-z 0-9 + /`, the last one possibly ending in
 * `=` or `==`. One linear pass: a regex with a repeated group exhausts the engine's backtracking
 * stack on payloads of a few megabytes.
 */
export function isBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  let padding = 0;
  if (value.endsWith("==")) padding = 2;
  else if (value.endsWith("=")) padding = 1;
  for (let i = 0; i < value.length - padding; i++) {
    const c = value.charCodeAt(i);
    if (
      !(
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 43 ||
        c === 47
      )
    )
      return false;
  }
  return true;
}

/** The machine's consent, a consent `TypeError` turned into a protocol error. */
export function consent(value: unknown): MachineConsent {
  try {
    return parseMachineConsent(value);
  } catch (e) {
    if (e instanceof TypeError) throw new DeviceProtocolError(`Invalid consent: ${e.message}`);
    throw e;
  }
}
