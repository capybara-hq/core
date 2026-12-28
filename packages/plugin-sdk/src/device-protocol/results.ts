import { parseTreeStop } from "../device-controls.js";
import {
  type ExecStatus,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_SCAN_RESULTS,
  parseExecResult,
  parseExecWriteMerge,
} from "../device-provider.js";
import { parseExecNetworkReport } from "../device-rules.js";
import {
  absolutePath,
  bool,
  boundedArray,
  consent,
  isBase64,
  isRecord,
  keys,
  nonNegativeInt,
  obj,
  parseRoots,
  projectName,
  str,
  tags,
  wire,
} from "./guards.js";
import {
  type DeviceListResult,
  type DeviceOp,
  type DeviceOpResults,
  DeviceProtocolError,
  type DeviceScanResult,
} from "./types.js";

/** A `list` result: null, or at most {@link MAX_DEVICE_LIST_ENTRIES} named entries. */
function parseListResult(result: unknown): DeviceListResult {
  if (result === null) return null;
  const r = obj(result, "list result");
  const entries = boundedArray(r.entries, "entries", MAX_DEVICE_LIST_ENTRIES, "entries").map(
    (e, i) => {
      const what = `field "entries[${i}]"`;
      if (!isRecord(e)) throw new DeviceProtocolError(`${what} must be an object`);
      const name = e.name;
      if (
        typeof name !== "string" ||
        name === "" ||
        name === "." ||
        name === ".." ||
        name.includes("/")
      ) {
        throw new DeviceProtocolError(
          `${what}.name must be a non-empty string without "/", other than "." and ".."`,
        );
      }
      return { name, isDir: bool(e, "isDir") };
    },
  );
  return { entries, truncated: bool(r, "truncated") };
}

/** A `scan` result: at most {@link MAX_DEVICE_SCAN_RESULTS} candidates. */
function parseScanResult(v: unknown): DeviceScanResult {
  const label = "scan result";
  return boundedArray(v, label, MAX_DEVICE_SCAN_RESULTS, "candidates").map((e, i) => {
    const what = `field "${label}[${i}]"`;
    if (!isRecord(e)) throw new DeviceProtocolError(`${what} must be an object`);
    return {
      path: absolutePath(e.path, `${what}.path`),
      suggestedName: projectName(e.suggestedName, `${what}.suggestedName`),
    };
  });
}

/** A `backgroundStatus` result ({@link ExecStatus}). */
function parseStatusResult(result: unknown): ExecStatus {
  const r = obj(result, "backgroundStatus result");
  keys(r, [
    "state",
    "exitCode",
    "timedOut",
    "network",
    "dropped",
    "droppedCount",
    "conflicts",
    "conflictCount",
    "mergeError",
  ]);
  if (
    r.state !== "running" &&
    r.state !== "exited" &&
    r.state !== "unknown" &&
    r.state !== "too_old"
  )
    throw new DeviceProtocolError('field "state" must be running, exited, unknown or too_old');
  const out: ExecStatus = { state: r.state };
  if (r.exitCode !== undefined) {
    if (r.state !== "exited")
      throw new DeviceProtocolError('field "exitCode" is only for an exited command');
    if (r.exitCode !== null && !Number.isSafeInteger(r.exitCode))
      throw new DeviceProtocolError('field "exitCode" must be an integer or null');
    out.exitCode = r.exitCode as number | null;
  }
  if (Object.hasOwn(r, "timedOut")) {
    if (r.timedOut !== true || out.state !== "exited" || out.exitCode !== null)
      throw new DeviceProtocolError('field "timedOut" requires true, exited and a null exit code');
    out.timedOut = true;
  }
  if (r.network !== undefined) out.network = wire(() => parseExecNetworkReport(r.network));
  return r.state === "exited" ? { ...out, ...parseExecWriteMerge(r) } : out;
}

/**
 * Validates the `result` of a successful `res` for `op`; throws {@link DeviceProtocolError}. It
 * checks the result alone. The caller checks both kill arrays against the requested tags for
 * the authenticated org, device and instance. Never use a returned tag to select server records.
 * For a tail the caller checks `nextByte` lies between `fromByte` and `fromByte + maxBytes`.
 */
export function parseOpResult<Op extends DeviceOp>(op: Op, result: unknown): DeviceOpResults[Op];
export function parseOpResult(op: DeviceOp, result: unknown): DeviceOpResults[DeviceOp] {
  switch (op) {
    case "exec":
      return wire(() => parseExecResult(result));
    case "backgroundStart": {
      const r = obj(result, "backgroundStart result");
      keys(r, ["startedAt"]);
      const startedAt = str(r, "startedAt");
      if (Number.isNaN(Date.parse(startedAt)) || !/^\d{4}-\d{2}-\d{2}T/.test(startedAt))
        throw new DeviceProtocolError('field "startedAt" must be an ISO 8601 time');
      return { startedAt };
    }
    case "backgroundStatus":
      return parseStatusResult(result);
    case "backgroundTail": {
      const r = obj(result, "backgroundTail result");
      keys(r, ["stdout", "stderr", "nextByte", "truncated"]);
      return {
        stdout: str(r, "stdout"),
        stderr: str(r, "stderr"),
        nextByte: nonNegativeInt(r, "nextByte"),
        truncated: bool(r, "truncated"),
      };
    }
    case "stopTree":
      return wire(() => parseTreeStop(result));
    case "lowerCeiling":
      return consent(result);
    case "kill": {
      const r = obj(result, "kill result");
      keys(r, ["killed", "stopped"]);
      return { killed: tags(r, "killed"), stopped: tags(r, "stopped") };
    }
    case "readFile": {
      if (result === null) return null;
      const r = obj(result, "readFile result");
      keys(r, ["dataB64", "truncated"]);
      const dataB64 = str(r, "dataB64");
      if (!isBase64(dataB64)) throw new DeviceProtocolError('field "dataB64" must be base64');
      return { dataB64, truncated: bool(r, "truncated") };
    }
    case "stat": {
      if (result === null) return null;
      const r = obj(result, "stat result");
      keys(r, ["size", "isDir"]);
      return { size: nonNegativeInt(r, "size"), isDir: bool(r, "isDir") };
    }
    case "create": {
      const r = obj(result, "create result");
      keys(r, ["roots"]);
      return { roots: parseRoots(r.roots) };
    }
    case "resume": {
      const r = obj(result, "resume result");
      keys(r, ["state"]);
      if (r.state !== "resumed" && r.state !== "gone")
        throw new DeviceProtocolError('field "state" must be resumed or gone');
      return { state: r.state };
    }
    case "list":
      return parseListResult(result);
    case "scan":
      return parseScanResult(result);
    case "settings":
    case "writeFile":
    case "suspend":
    case "destroy":
      if (result !== null) throw new DeviceProtocolError(`${op} result must be null`);
      return null;
    default:
      throw new DeviceProtocolError(`Unknown operation ${String(op)}`);
  }
}
