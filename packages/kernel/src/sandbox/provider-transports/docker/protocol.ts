import { validateSandboxPathShape } from "@capybara-hq/plugin-sdk";
import { isStrictObject, parseStrictJson } from "../../device-engine-guard/strict-json.js";
import { FRAME_MAX, LONE_SURROGATE, REPLY_MAX } from "./types.js";

/** A refusal of the transport's own checks: nothing more is sent. */
export class DockerTransportRefusal extends Error {
  constructor(message = "Docker device request refused") {
    super(message);
    this.name = "DockerTransportRefusal";
  }
}

/** The agent answered `ok: false`; `code` is its refusal code. */
export class DockerAgentRefusal extends Error {
  constructor(
    readonly subcommand: string,
    readonly code: string,
    detail: string,
  ) {
    super(`The sandbox agent refused ${subcommand} (${code})${detail ? `: ${detail}` : ""}`);
    this.name = "DockerAgentRefusal";
  }
}

export function requireProof(value: unknown, message?: string): asserts value {
  if (!value) throw new DockerTransportRefusal(message);
}

export function positive(n: number) {
  requireProof(Number.isSafeInteger(n) && n > 0);
  return n;
}

export function record(value: unknown): Record<string, unknown> {
  requireProof(isStrictObject(value));
  return value;
}

export function exactKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = record(value);
  const own = Object.keys(object);
  requireProof(own.length === keys.length && keys.every((key) => Object.hasOwn(object, key)));
  return object;
}

/**
 * Deep equality that ignores prototypes: the route's strict parse answers null-prototype objects.
 * Key order does not matter; array order does.
 */
export function same(actual: unknown, expected: unknown): boolean {
  try {
    return canonicalJson(actual) === canonicalJson(expected);
  } catch {
    return false;
  }
}

export const isGone = (value: unknown) => same(value, { status: 404 });

/** null, [] or {} all mean "none" in an inspect answer (Docker drops empty fields unevenly). */
export const empty = (value: unknown) =>
  value === null ||
  value === undefined ||
  (Array.isArray(value) && value.length === 0) ||
  (isStrictObject(value) && Object.keys(value).length === 0);

export const off = (value: unknown) =>
  value === "" || value === 0 || value === false || value === undefined || empty(value);

export function isPlain(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** The agent's own path rule (check_path): absolute, normalized, no `.` segment, no trailing /. */
export function agentPath(path: string) {
  requireProof(
    typeof path === "string" &&
      validateSandboxPathShape(path).length === 0 &&
      !LONE_SURROGATE.test(path) &&
      (path === "/" || !path.endsWith("/")) &&
      path.split("/").every((segment) => segment !== "." && decodedSegment(segment) !== "."),
    "The path must be absolute and normalized.",
  );
  return path;
}

function decodedSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function under(path: string, root: string) {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** Canonical JSON as the agent writes and reads it: sorted keys, no whitespace, integers only. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    requireProof(Number.isSafeInteger(value));
    return String(value);
  }
  if (typeof value === "string") {
    requireProof(!LONE_SURROGATE.test(value));
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  requireProof(isStrictObject(value));
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${canonicalJson(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

/** Only a local serialization refusal can carry this fixed diagnostic through the broker. */
const frameRefusals = new WeakSet<DockerTransportRefusal>();

export function isDockerFrameRefusal(error: unknown): error is DockerTransportRefusal {
  return frameRefusals.has(error as DockerTransportRefusal);
}

function refuseFrame(message: string): never {
  const error = new DockerTransportRefusal(message);
  frameRefusals.add(error);
  throw error;
}

export function checkFrameSize(size: number) {
  if (size > FRAME_MAX)
    refuseFrame(
      "The Docker agent frame exceeds 8 MiB + 64 KiB. Reduce the input or other request fields.",
    );
}

export function checkedDockerInput(value: string) {
  if (typeof value !== "string" || LONE_SURROGATE.test(value))
    refuseFrame("Provide valid Unicode for Docker stdin. Remove unpaired UTF-16 surrogates.");
  return value;
}

export function encodeInput(value: string) {
  checkedDockerInput(value);
  checkFrameSize(4 * Math.ceil(Buffer.byteLength(value) / 3));
  const bytes = Buffer.from(value);
  try {
    return bytes.toString("base64");
  } finally {
    bytes.fill(0);
  }
}

/** The limit covers the entire canonical JSON body, excluding its four-byte length. */
export function requestFrame(fields: Record<string, unknown>) {
  const body = canonicalJson(fields);
  const size = Buffer.byteLength(body);
  checkFrameSize(size);
  const frame = Buffer.alloc(4 + size);
  frame.writeUInt32BE(size);
  frame.write(body, 4);
  return frame;
}

/**
 * The agent's stdout for a subcommand that streams nothing: exactly one canonical result frame
 * and no byte after it. Throws {@link DockerAgentRefusal} for `ok: false`.
 */
export function agentResult(sub: string, stdout: Buffer): unknown {
  requireProof(stdout.length >= 4);
  const size = stdout.readUInt32BE(0);
  requireProof(size <= REPLY_MAX && stdout.length === 4 + size);
  const body = stdout.subarray(4);
  let frame: unknown;
  try {
    frame = parseStrictJson(body, REPLY_MAX);
  } catch {
    throw new DockerTransportRefusal();
  }
  requireProof(canonicalJson(frame) === body.toString("utf8"));
  const result = record(frame);
  requireProof(result.t === "result");
  if (result.ok === true) return exactKeys(result, ["t", "ok", "value"]).value;
  requireProof(result.ok === false);
  const error = exactKeys(exactKeys(result, ["t", "ok", "error"]).error, ["code", "message"]);
  requireProof(typeof error.code === "string" && /^[a-z_]{1,64}$/.test(error.code));
  requireProof(typeof error.message === "string");
  // The message comes from inside the sandbox: bounded, without control characters.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are replaced
  const detail = error.message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
  throw new DockerAgentRefusal(sub, error.code, detail);
}

export function base64(value: unknown, max: number): Buffer {
  requireProof(
    typeof value === "string" &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value),
  );
  const data = Buffer.from(value, "base64");
  requireProof(data.length <= max && data.toString("base64") === value);
  return data;
}
