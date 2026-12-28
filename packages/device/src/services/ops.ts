import {
  DEVICE_SERVICE_FILES_MAX_BYTES,
  DEVICE_SERVICE_ID_RE,
  DEVICE_SERVICE_MAX_MESSAGE,
  type DeviceServiceUploadRef,
  type HostServiceStop,
  isSandboxScopeDeniedError,
  type OperationRules,
  parseHostServiceStop,
  parseServiceAdmission,
  parseServiceNetworkRoute,
  parseServiceNetworkSnapshot,
  parseServicePlacement,
  type ServiceAdmission,
  type ServiceNetworkRoute,
  type ServiceNetworkSnapshot,
  type ServicePlacement,
} from "@capybara-hq/plugin-sdk";
import { parseDeviceServiceRules } from "@capybara-hq/plugin-sdk/device-protocol";
import type { ReceiptTiming } from "../deadlines.js";
import { SandboxRuntimeError } from "../exec/operation-types.js";
import { ENV_NAME_RE } from "../exec/shared.js";
import { HostConsentNeededError, type HostConsentReason } from "./host-consent.js";
import {
  checkRelativePath,
  FILES_DIGEST_RE,
  type LocalServiceSpec,
  ServiceFilesNeededError,
  ServiceSpecError,
  type ServiceSupervisor,
} from "./supervisor.js";
import type { ServiceUploads, UploadRange } from "./uploads.js";

/** How long before the envelope's deadline a `service.request` stops waiting, to answer in time. */
export const DEADLINE_MARGIN_MS = 250;

/** The longest a `service.request` may wait for the service's answer. */
export const MAX_SERVICE_REQUEST_TIMEOUT_MS = 600_000;

/**
 * The service request bodies the device-local provider sends on the dial-in relay (browser use
 * plan Task 10/11), beside the device protocol's `{ op, args }` operations:
 *
 * - `{ op: "service.ensure", spec: { name, entry, args, files, env? }, rules, ifRunning? }`
 *   answers the `DeviceServiceStatus`; `files` values are standard base64. Services use their
 *   own state directories and only the public network baseline. A running service
 *   started with another network is restarted with this one; `ifRunning: true` reads only
 *   `spec.name` (device-local sends `{ name }`; `entry` and `args` may then be left out), starts nothing when
 *   the service is stopped (it answers the stopped status) and restarts a running one whose
 *   network changed from the spec it was launched with and its stored code. `files` may be left
 *   out when `filesDigest` (the provider's opaque name for the files, {@link FILES_DIGEST_RE}) is
 *   given: a start then uses the files already in the service's code directory
 *   (`<device dir>/svc-files/<name>`) when they were written under the same digest, and otherwise
 *   answers `files_needed` (send again with the files). A start with neither files nor a digest
 *   answers `files_needed` too. `host: true` starts a host service (outside the device sandbox, as
 *   the machine's user) within its local ceiling and under a kernel placement.
 * - `service.upload` stages an ordered range for the current socket only. A final
 *   `service.ensure` names the upload and its file lengths instead of inline files.
 * - `{ op: "service.stop", name }` stops a sandbox service and answers null.
 * - `service.stopHost` echoes the exact enrollment and placement after verified exit.
 * - `{ op: "service.status", name }` answers the `DeviceServiceStatus`.
 * - `{ op: "service.request", name, body, timeoutMs }` answers `{ body }` (base64 both ways).
 * - `{ op: "service.event.ack", name, seq }` answers null: the provider had the kernel store the
 *   host service's event `seq` (relayed as an `event` body `{ op: "service.event", name, seq,
 *   body }`), so the device no longer keeps it for a resend.
 */
export type ServiceOpBody =
  | UploadRange
  | {
      op: "service.ensure";
      spec: LocalServiceSpec;
      upload?: DeviceServiceUploadRef;
      rules: OperationRules;
      ifRunning?: boolean;
      filesDigest?: string;
      host?: true;
      placement?: ServicePlacement;
    }
  | { op: "service.network"; snapshot: ServiceNetworkSnapshot }
  | { op: "service.stop"; name: string }
  | { op: "service.stopHost"; stop: HostServiceStop }
  | { op: "service.status"; name: string }
  | {
      op: "service.request";
      name: string;
      body: Uint8Array;
      timeoutMs: number;
      admission?: ServiceAdmission;
      route?: ServiceNetworkRoute;
    }
  | { op: "service.event.ack"; name: string; seq: number };

/** The answer body of a service op (the `res` envelope's body). */
export type ServiceOpAnswer =
  | { ok: true; result: unknown }
  | {
      ok: false;
      error: {
        kind: "consent_needed";
        message: string;
        key: string;
        digest: string;
        reason: HostConsentReason;
      };
    }
  | {
      ok: false;
      error: {
        kind: "invalid" | "unsupported" | "denied" | "files_needed" | "error" | "answer_not_sent";
        message: string;
      };
    };

/** Whether a relay body is a service op (`op` starting with `service.`), not a device operation. */
export function isServiceOpBody(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { op?: unknown }).op === "string" &&
    (body as { op: string }).op.startsWith("service.")
  );
}

// One flat character class with the padding at the end, plus a length check: a repeated group
// (`(?:[…]{4})*`) overflows the regex stack on the megabytes of a service's files.
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function invalid(message: string): never {
  throw new ServiceSpecError(message);
}

function record(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) invalid(`${what} must be an object`);
  return v as Record<string, unknown>;
}

function keys(o: Record<string, unknown>, allowed: string[], what: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) invalid(`${what} has unknown key ${k}`);
}

function str(v: unknown, what: string, max = 4096): string {
  if (typeof v !== "string" || v.length > max) invalid(`${what} must be a string`);
  return v;
}

function base64(v: unknown, what: string): Uint8Array {
  const s = str(v, what, Number.MAX_SAFE_INTEGER);
  if (s.length % 4 !== 0 || !BASE64_RE.test(s)) invalid(`${what} must be standard padded base64`);
  return new Uint8Array(Buffer.from(s, "base64"));
}

function uploadId(v: unknown) {
  if (
    typeof v !== "string" ||
    !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(v)
  )
    invalid("Expected a service upload UUID");
  return v;
}

function uploadRef(value: unknown): DeviceServiceUploadRef {
  const ref = record(value, "service upload");
  keys(ref, ["id", "files"], "service upload");
  if (!Array.isArray(ref.files) || !ref.files.length || ref.files.length > 4096)
    invalid("Invalid service upload manifest");
  const files: DeviceServiceUploadRef["files"] = [];
  let previous = "";
  for (const pair of ref.files) {
    if (!Array.isArray(pair) || pair.length !== 2) invalid("Invalid service upload file");
    const [path, size] = pair;
    if (
      typeof path !== "string" ||
      path <= previous ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > DEVICE_SERVICE_FILES_MAX_BYTES
    )
      invalid("Invalid service upload path order or size");
    previous = checkRelativePath(path, "A service file path");
    files.push([path, size]);
  }
  return { id: uploadId(ref.id), files };
}

function parseServiceUpload(o: Record<string, unknown>): UploadRange {
  keys(o, ["op", "id", "name", "filesDigest", "offset", "total", "data"], "service.upload");
  const { name, filesDigest, offset, total } = o;
  if (
    typeof name !== "string" ||
    !DEVICE_SERVICE_ID_RE.test(name) ||
    typeof filesDigest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(filesDigest) ||
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > DEVICE_SERVICE_FILES_MAX_BYTES ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= total
  ) {
    invalid("Invalid service upload identity or range");
  }
  const encoded = str(o.data, "service upload bytes", 4 * Math.ceil((2 * 1024 * 1024) / 3));
  const data = Buffer.from(encoded, "base64");
  if (
    !data.length ||
    data.length > 2 * 1024 * 1024 ||
    data.length > total - offset ||
    data.toString("base64") !== encoded
  ) {
    invalid("Expected a bounded canonical base64 service upload range");
  }
  return { op: "service.upload", id: uploadId(o.id), name, filesDigest, total, offset, data };
}

function parseServiceSpecFiles(raw: unknown): Record<string, Uint8Array> | undefined {
  if (raw === undefined) return undefined;
  const files: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(record(raw, "spec.files"))) {
    files[k] = base64(v, `spec.files[${k}]`);
  }
  return files;
}

function parseServiceSpecEnv(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(record(raw, "spec.env"))) {
    if (!ENV_NAME_RE.test(k)) invalid(`spec.env has an invalid variable name ${k}`);
    env[k] = str(v, `spec.env.${k}`, 65536);
  }
  return env;
}

function parseServiceEnsureSpec(o: Record<string, unknown>, nameOnly: boolean): LocalServiceSpec {
  const s = record(o.spec, "service.ensure spec");
  keys(s, ["name", "runtime", "entry", "args", "files", "env"], "service.ensure spec");
  if (s.runtime !== undefined && s.runtime !== "node") {
    invalid('service.ensure spec runtime must be "node"');
  }
  // ifRunning reads only the name: device-local sends `{ name }` there, the kernel's fuller
  // `{ name, entry: "", args: [], files: {} }` passes too
  const entry = nameOnly && s.entry === undefined ? "" : s.entry;
  const args = nameOnly && s.args === undefined ? [] : s.args;
  if (!Array.isArray(args) || args.length > 256) invalid("spec.args must be a string array");
  if (o.upload !== undefined && (s.files !== undefined || nameOnly || !o.filesDigest)) {
    invalid("An upload needs a digest and cannot be combined with inline files or a status check");
  }
  const files = parseServiceSpecFiles(s.files);
  const env = parseServiceSpecEnv(s.env);
  return {
    name: str(s.name, "spec.name", 80),
    entry: str(entry, "spec.entry", 512),
    args: args.map((a, i) => str(a, `spec.args[${i}]`, 65536)),
    ...(files && { files }),
    ...(env && { env }),
    ...(o.host === true && { host: true as const }),
  };
}

function parseServiceEnsure(
  o: Record<string, unknown>,
): Extract<ServiceOpBody, { op: "service.ensure" }> {
  keys(
    o,
    ["op", "spec", "rules", "ifRunning", "filesDigest", "host", "placement", "upload"],
    "service.ensure",
  );
  if (o.host !== undefined && o.host !== true) invalid("service.ensure host must be true");
  if (
    o.filesDigest !== undefined &&
    (typeof o.filesDigest !== "string" || !FILES_DIGEST_RE.test(o.filesDigest))
  ) {
    invalid("service.ensure filesDigest must be 1 to 128 characters of A-Z a-z 0-9 : _ -");
  }
  if (o.ifRunning !== undefined && typeof o.ifRunning !== "boolean") {
    invalid("service.ensure ifRunning must be a boolean");
  }
  let placement: ServicePlacement | undefined;
  try {
    placement = parseServicePlacement(o.placement, {
      host: o.host as true | undefined,
      ifRunning: o.ifRunning as boolean | undefined,
    });
  } catch (e) {
    invalid((e as Error).message);
  }
  const spec = parseServiceEnsureSpec(o, o.ifRunning === true);
  let rules: OperationRules;
  try {
    rules = parseDeviceServiceRules(o.rules);
  } catch (e) {
    invalid((e as Error).message);
  }
  if (rules.privateHosts.length) invalid("A service has no private host approvals");
  return {
    op: "service.ensure",
    spec,
    rules,
    ...(placement && { placement }),
    ...(o.upload !== undefined && { upload: uploadRef(o.upload) }),
    ...(o.ifRunning === true && { ifRunning: true }),
    ...(typeof o.filesDigest === "string" && { filesDigest: o.filesDigest }),
    ...(o.host === true && { host: true as const }),
  };
}

function parseServiceRequest(
  o: Record<string, unknown>,
): Extract<ServiceOpBody, { op: "service.request" }> {
  keys(o, ["op", "name", "body", "timeoutMs", "admission", "route"], "service.request");
  const timeoutMs = o.timeoutMs;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_SERVICE_REQUEST_TIMEOUT_MS
  ) {
    invalid(
      `service.request timeoutMs must be an integer from 1 to ${MAX_SERVICE_REQUEST_TIMEOUT_MS}`,
    );
  }
  const decoded = base64(o.body, "service.request body");
  if (decoded.byteLength > DEVICE_SERVICE_MAX_MESSAGE) {
    invalid(`service.request body exceeds ${DEVICE_SERVICE_MAX_MESSAGE} bytes`);
  }
  let route: ServiceNetworkRoute | undefined;
  if (o.route !== undefined) {
    if (o.admission !== undefined) invalid("A sandbox route cannot carry host admission");
    try {
      route = parseServiceNetworkRoute(o.route);
    } catch {
      invalid("Invalid service network route");
    }
  }
  let admission: ServiceAdmission | undefined;
  try {
    if (o.admission !== undefined) admission = parseServiceAdmission(o.admission);
  } catch (e) {
    invalid((e as Error).message);
  }
  if (admission && admission.service !== o.name) invalid("Wrong service admission");
  return {
    op: "service.request",
    name: str(o.name, "service.request name", 80),
    body: decoded,
    timeoutMs,
    ...(route && { route }),
    ...(admission && { admission }),
  };
}

function parseServiceEventAck(
  o: Record<string, unknown>,
): Extract<ServiceOpBody, { op: "service.event.ack" }> {
  keys(o, ["op", "name", "seq"], "service.event.ack");
  if (typeof o.seq !== "number" || !Number.isSafeInteger(o.seq) || o.seq < 0) {
    invalid("service.event.ack seq must be a non-negative safe integer");
  }
  const name = str(o.name, "service.event.ack name", 80);
  if (!DEVICE_SERVICE_ID_RE.test(name)) invalid("service.event.ack name must be a service id");
  return { op: "service.event.ack", name, seq: o.seq };
}

/** Strictly parses a service op body; throws {@link ServiceSpecError}. */
export function parseServiceOpBody(body: unknown): ServiceOpBody {
  const o = record(body, "A service request");
  const op = o.op;
  switch (op) {
    case "service.upload":
      return parseServiceUpload(o);
    case "service.network": {
      const { op: _, ...snapshot } = o;
      try {
        return { op, snapshot: parseServiceNetworkSnapshot(snapshot) };
      } catch {
        return invalid("Invalid service network snapshot");
      }
    }
    case "service.ensure":
      return parseServiceEnsure(o);
    case "service.stopHost": {
      const { op: _, ...fields } = o;
      try {
        return { op, stop: parseHostServiceStop(fields) };
      } catch (error) {
        return invalid((error as Error).message);
      }
    }
    case "service.stop":
    case "service.status":
      keys(o, ["op", "name"], op);
      return { op, name: str(o.name, `${op} name`, 80) };
    case "service.request":
      return parseServiceRequest(o);
    case "service.event.ack":
      return parseServiceEventAck(o);
    default:
      return invalid(`Unknown service operation ${String(op)}`);
  }
}

interface ServeServiceOpOptions {
  uploads?: ServiceUploads;
  deadlineMs?: number;
  timing?: ReceiptTiming;
  launchSignal?: AbortSignal;
}

async function serveServiceEnsure(
  services: ServiceSupervisor,
  parsed: Extract<ServiceOpBody, { op: "service.ensure" }>,
  signal: AbortSignal,
  opts: ServeServiceOpOptions,
): Promise<ServiceOpAnswer> {
  if (parsed.upload) {
    if (!opts.uploads) invalid("Service uploads require an active device connection");
    signal.throwIfAborted();
    parsed.spec.files = opts.uploads.take(
      parsed.upload,
      parsed.spec.name,
      parsed.filesDigest,
      parsed.spec.entry,
    );
  }
  const wait =
    parsed.host && !parsed.ifRunning && opts.deadlineMs !== undefined
      ? AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.max(1, opts.deadlineMs - DEADLINE_MARGIN_MS)),
        ])
      : signal;
  const result = await services.ensure(parsed.spec, parsed.rules.publicNetwork, wait, {
    ...(opts.launchSignal && { launchSignal: opts.launchSignal }),
    ...(parsed.placement && { placement: parsed.placement }),
    ...(parsed.ifRunning && { ifRunning: true }),
    ...(parsed.filesDigest !== undefined && { filesDigest: parsed.filesDigest }),
  });
  return { ok: true, result };
}

function serviceErrorKind(
  error: unknown,
): "invalid" | "unsupported" | "denied" | "files_needed" | "error" {
  if (error instanceof ServiceFilesNeededError) return "files_needed";
  if (error instanceof ServiceSpecError) return "invalid";
  if (error instanceof SandboxRuntimeError) return "unsupported";
  if (isSandboxScopeDeniedError(error)) return "denied";
  return "error";
}

/**
 * Serves one service op body: parses it strictly, then asks the supervisor. Never throws: a
 * malformed body answers `invalid`, a host without services `unsupported`, any other failure
 * `error`, each with an actionable message.
 */
export async function serveServiceOp(
  services: ServiceSupervisor | undefined,
  body: unknown,
  signal: AbortSignal,
  /** Waits that can outlast the request envelope end early enough to send a response. */
  opts: ServeServiceOpOptions = {},
): Promise<ServiceOpAnswer> {
  try {
    const parsed = parseServiceOpBody(body);
    if (!services) {
      return {
        ok: false,
        error: { kind: "unsupported", message: "This device program serves no device services" },
      };
    }
    switch (parsed.op) {
      case "service.upload":
        if (!opts.uploads) invalid("Service uploads require an active device connection");
        signal.throwIfAborted();
        return { ok: true, result: opts.uploads.append(parsed) };
      case "service.ensure":
        return await serveServiceEnsure(services, parsed, signal, opts);
      case "service.stop":
        await services.stopSandbox(parsed.name, signal);
        return { ok: true, result: null };
      case "service.stopHost":
        return { ok: true, result: await services.stopHost(parsed.stop, signal) };
      case "service.status":
        return { ok: true, result: services.status(parsed.name) };
      case "service.event.ack":
        await services.ackEvent(parsed.name, parsed.seq);
        return { ok: true, result: null };
      case "service.network":
        if (!opts.timing) invalid("Missing service network delivery proof");
        return {
          ok: true,
          result: await services.syncNetwork(parsed.snapshot, opts.timing, signal),
        };
      case "service.request": {
        const timeoutMs =
          opts.deadlineMs === undefined
            ? parsed.timeoutMs
            : Math.max(1, Math.min(parsed.timeoutMs, opts.deadlineMs - DEADLINE_MARGIN_MS));
        const reply = await services.request(parsed.name, parsed.body, {
          timeoutMs,
          signal,
          ...(parsed.route && { route: parsed.route }),
          ...(parsed.admission && { admission: parsed.admission }),
          ...(opts.launchSignal && { launchSignal: opts.launchSignal }),
        });
        return { ok: true, result: { body: Buffer.from(reply).toString("base64") } };
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof HostConsentNeededError) {
      return {
        ok: false,
        error: {
          kind: "consent_needed",
          message,
          key: error.key,
          digest: error.digest,
          reason: error.reason,
        },
      };
    }
    return {
      ok: false,
      error: {
        kind: serviceErrorKind(error),
        message,
      },
    };
  }
}
