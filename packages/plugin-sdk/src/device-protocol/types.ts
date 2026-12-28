import type { TreeStop } from "../device-controls.js";
import type {
  ExecRequest,
  ExecResult,
  ExecStatus,
  ExecTail,
  SandboxLimits,
  SandboxRoots,
} from "../device-provider.js";
import type { MachineConsent, OperationRules } from "../device-rules.js";
import type { ServiceNetworkAccess } from "../service-network-access.js";

/**
 * The major version of {@link DEVICE_DIAL_IN_PROTOCOL}. Protocol 10 is `device-provider@2` on the
 * wire: every work request carries its rules, and there are no operation scopes, no instance
 * binding and no permission support report. No reader of an older major is kept, so a machine of
 * an older protocol is refused and must be updated.
 */
export const DEVICE_PROTOCOL_VERSION = 10;

/**
 * The dial-in protocol `capybara-device` speaks (`<name>/<major>`, see `DIAL_IN_PROTOCOL_RE`): the
 * value of the `X-Capybara-Device-Protocol` header, of the hello envelope's `protocol` and of the
 * sign-in's `protocol`. The provider serving its devices declares it as `permissions.dialIn`.
 * The kernel checks only the envelope (`DialInMachineFrame`); the bodies the envelope carries are
 * this module's ({@link parseDeviceFrame}).
 */
export const DEVICE_DIAL_IN_PROTOCOL = `capybara-device/${DEVICE_PROTOCOL_VERSION}` as const;

/**
 * The WebSocket close code the kernel sends a connected machine when the device's provider was
 * switched off for the device's organization or for the whole deployment (or when the machine
 * connects while it is off). Not a network drop. The contract for the program: it must stop
 * every host service it runs (the kernel has marked their stops owed) and keep reconnecting with
 * backoff, without exiting, so that once the provider is on again it gets the owed stops on that
 * connection and confirms them. Unused by every other close: the kernel sends 4001, 4002, 4003,
 * 4400 and 4409, the machine 4400 and 4401.
 */
export const DEVICE_CLOSE_PROVIDER_OFF = 4004;

/**
 * The operations the kernel asks a device to run, including the separate control operations:
 *
 * - work, carrying the call's rules: `exec`, `backgroundStart`, `readFile`, `writeFile`, `stat`
 *   (`create` and `resume` carry the instance's network baseline the same way);
 * - by command tag: `backgroundStatus`, `backgroundTail`, `kill` (including unseen tags);
 * - browsing for the project picker: `list`, `scan`;
 * - lifecycle: `create`, `resume`, `suspend`, `destroy`;
 * - control: `settings` for keep-awake preferences, `stopTree` and `lowerCeiling`.
 *
 * The device services keep their own flat bodies ({@link DEVICE_SERVICE_OPS}).
 */
export type DeviceOp =
  | "exec"
  | "backgroundStart"
  | "backgroundStatus"
  | "backgroundTail"
  | "kill"
  | "stopTree"
  | "lowerCeiling"
  | "readFile"
  | "writeFile"
  | "stat"
  | "list"
  | "scan"
  | "create"
  | "resume"
  | "suspend"
  | "destroy"
  | "settings";

export const DEVICE_OPS: readonly DeviceOp[] = [
  "exec",
  "backgroundStart",
  "backgroundStatus",
  "backgroundTail",
  "kill",
  "stopTree",
  "lowerCeiling",
  "readFile",
  "writeFile",
  "stat",
  "list",
  "scan",
  "create",
  "resume",
  "suspend",
  "destroy",
  "settings",
];

/**
 * The device service request bodies (`{ op, name, … }`, not `{ op, args }`): parsed by the
 * machine's service op parser, never by {@link parseDeviceFrame}.
 */
export const DEVICE_SERVICE_OPS = Object.freeze([
  "service.ensure",
  "service.upload",
  "service.stop",
  "service.stopHost",
  "service.status",
  "service.request",
  "service.event.ack",
  "service.network",
] as const);

/** A device service request op ({@link DEVICE_SERVICE_OPS}). */
export type DeviceServiceOp = (typeof DEVICE_SERVICE_OPS)[number];

/** Whether a request body is a device service request ({@link DEVICE_SERVICE_OPS}). */
export function isDeviceServiceOp(body: unknown): body is { op: DeviceServiceOp } {
  return (
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    typeof (body as Record<string, unknown>).op === "string" &&
    (DEVICE_SERVICE_OPS as readonly string[]).includes(
      (body as Record<string, unknown>).op as string,
    )
  );
}

/**
 * Optional capabilities a device announces in its hello: `networkReport` means exec results may
 * carry `network` (`ExecNetworkReport`); `projects` means the device serves `list` and `scan`
 * (the provider never sends `list` or `scan` to a device that did not announce `projects`);
 * `hostServices` means the device runs host services (`service.ensure` with `host`) outside its
 * sandbox.
 */
export type DeviceFeature = "networkReport" | "projects" | "hostServices";
export const DEVICE_FEATURES: readonly DeviceFeature[] = [
  "networkReport",
  "projects",
  "hostServices",
];

/**
 * A directory a `scan` found that looks like a project (it holds `.git` or `AGENTS.md`): a
 * suggestion, not a project. `path` is absolute ({@link validateSandboxPathShape});
 * `suggestedName` is a guess from its basename ({@link isDeviceProjectName}) the owner may change.
 */
export interface DeviceProjectCandidate {
  path: string;
  suggestedName: string;
}

/**
 * The identity of a host's OS boot or of a program run: 1 to 128 characters of letters, digits,
 * `.`, `_`, `:` and `-`.
 */
export const DEVICE_BOOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Whether `v` is a well-formed boot or program-run identity ({@link DEVICE_BOOT_ID_RE}). */
export function isDeviceBootId(v: unknown): v is string {
  return typeof v === "string" && DEVICE_BOOT_ID_RE.test(v);
}

/** Error kinds a device reports for a failed request. */
export type DeviceErrorKind = "gone" | "fs_gone" | "policy" | "error";

/** `exec` and `backgroundStart`: the provider's {@link ExecRequest}. */
export type DeviceExecArgs = ExecRequest & { authoritySource: "auto" | "once" };
/** `exec`: the provider's {@link ExecResult}. */
export type DeviceExecResult = ExecResult;
export type DeviceBackgroundStartResult = { startedAt: string };
export interface DeviceBackgroundStatusArgs {
  tag: string;
}
export interface DeviceBackgroundTailArgs {
  tag: string;
  fromByte: number;
  maxBytes: number;
}
export interface DeviceKillArgs {
  tags: string[];
}
/**
 * Each list holds up to 1,000 requested tags. The full reply must fit the negotiated
 * frame size. Retry a lost reply with the same `stopped` tags, even after restart.
 */
export interface DeviceKillResult {
  /** Requested live commands actually stopped by this call. Informational only. */
  killed: string[];
  /** Requested tags durably prevented from running, including never-started commands. */
  stopped: string[];
}
export interface DeviceReadFileArgs {
  path: string;
  maxBytes: number;
  rules: OperationRules;
}
export type DeviceReadFileResult = { dataB64: string; truncated: boolean } | null;
export interface DeviceWriteFileArgs {
  path: string;
  dataB64: string;
  rules: OperationRules;
}
export type DeviceWriteFileResult = null;
export interface DeviceStatArgs {
  path: string;
  rules: OperationRules;
}
export type DeviceStatResult = { size: number; isDir: boolean } | null;
export interface DeviceCreateArgs {
  limits: SandboxLimits;
  rules: OperationRules;
}
export interface DeviceResumeArgs {
  rules: OperationRules;
}
export interface DeviceCreateResult {
  roots: SandboxRoots;
}
export interface DeviceResumeResult {
  state: "resumed" | "gone";
}
/**
 * Lists one directory (absolute `path`, {@link validateSandboxPathShape}): at most `limit` entries
 * (at most {@link MAX_DEVICE_LIST_ENTRIES}). See `DeviceProvider.list` for the semantics.
 */
export interface DeviceListArgs {
  path: string;
  limit: number;
}
/**
 * One entry of a listed directory: `name` is never empty, `.` or `..` and holds no `/`. `isDir`
 * follows symbolic links (stat semantics): a link to a directory is `true`, a dangling link `false`,
 * and so is a link whose target the device cannot reach.
 */
export interface DeviceListEntry {
  name: string;
  isDir: boolean;
}
/**
 * The directory's entries sorted by code unit, `truncated` when more than `limit` exist; null only
 * when the path does not exist and the device could reach it (like `stat` / `readFile`). A file,
 * an unreadable directory, or a path the device cannot reach is an error (the latter a `policy`
 * refusal), never null.
 */
export type DeviceListResult = { entries: DeviceListEntry[]; truncated: boolean } | null;
/**
 * Looks for project-like directories under `base` (absolute, {@link validateSandboxPathShape}). A
 * `base` that does not exist answers `[]`; a `base` that is a file, unreadable, or outside what the
 * device reaches is an error. See `DeviceProvider.scan` for the traversal.
 */
export interface DeviceScanArgs {
  base: string;
}
/**
 * `base` itself and the directories at most {@link MAX_DEVICE_SCAN_DEPTH} levels below it that
 * hold a `.git` entry or an `AGENTS.md` file, sorted by `path` in code-unit order and cut to the
 * first {@link MAX_DEVICE_SCAN_RESULTS}. Never file contents. See `DeviceProvider.scan`.
 */
export type DeviceScanResult = DeviceProjectCandidate[];

/** Result type per op. */
export interface DeviceOpResults {
  exec: DeviceExecResult;
  backgroundStart: DeviceBackgroundStartResult;
  backgroundStatus: ExecStatus;
  backgroundTail: ExecTail;
  kill: DeviceKillResult;
  stopTree: TreeStop;
  lowerCeiling: MachineConsent;
  readFile: DeviceReadFileResult;
  writeFile: DeviceWriteFileResult;
  stat: DeviceStatResult;
  list: DeviceListResult;
  scan: DeviceScanResult;
  create: DeviceCreateResult;
  resume: DeviceResumeResult;
  suspend: null;
  destroy: null;
  settings: null;
}

/** A frame that is not valid device protocol (or came from the wrong side). */
export class DeviceProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceProtocolError";
  }
}

/** Why a device refused a project path: the `refusal` of a `project_refused` outcome. */
export type DeviceProjectRefusal = "other-connection" | "denied";
/**
 * An event body (the envelope's `event`): the machine's owner changed the consent while connected.
 */
export interface DeviceConsentChanged {
  type: "consent";
  consent: MachineConsent;
}
/**
 * Display-only downgrade during a live connection. A new hello can report cgroup
 * containment again. This event grants no authority and cannot acknowledge a stop.
 */
export interface DeviceContainmentChanged {
  type: "containment";
  containment: "process-group";
}
/** When the machine keeps itself awake: never, while operations run, or while connected. */
export type DeviceKeepAwake = "off" | "while-busy" | "connected";
/** The {@link DeviceKeepAwake} values. */
export const DEVICE_KEEP_AWAKE_MODES: readonly DeviceKeepAwake[] = Object.freeze([
  "off",
  "while-busy",
  "connected",
]);
/**
 * The `settings` request's arguments: the device's settings without security meaning, set on the
 * device page and sent by the kernel after the hello and on every change (best effort). The
 * machine applies them and answers `null`.
 */
export interface DeviceSettings {
  keepAwake: DeviceKeepAwake;
}
/**
 * The hello body (the envelope's `hello` carries the program facts: protocol, program version,
 * os, arch, boot and run identities, frame capacity). `consent` is the machine owner's consent for
 * this connection, read by the provider serving the device.
 */
export interface DeviceHello {
  roots: SandboxRoots;
  /**
   * Read by no provider (capybara-device always sends `false`); kept on the wire until the
   * device update that drops it.
   */
  sessionIsolation: boolean;
  /** Optional capabilities (unknown entries are dropped by the parser). */
  features?: DeviceFeature[];
  /**
   * The owner's home directory, an absolute path (a local device; the base of an auto-mode
   * project's relative path). A malformed value is dropped by the parser.
   */
  home?: string;
  consent: MachineConsent;
}

/** A request body (the envelope's `req`): one operation and its arguments. */
export interface DeviceRequestBody {
  op: DeviceOp;
  args: Readonly<Record<string, unknown>>;
}
/** A request as the device serves it: its body with the envelope's `id` and `deadlineMs`. */
export interface KernelRequest extends DeviceRequestBody {
  type: "req";
  id: string;
  deadlineMs: number;
  /** Kernel transport upper bound. Refuse service network leases when missing or uncertain. */
  transportBoundMs?: number;
}
/** A response body (the envelope's `res`): the result, or the typed failure. */
export type DeviceResponseBody =
  | { ok: true; result: unknown }
  | {
      ok: false;
      error: {
        /**
         * The typed failure: `denied` carries the SDK's scope denial (`SandboxScopeDeniedError`),
         * `unsettled` its unsettled work refusal, `unknown` its unknown outcome. `invalid` (the
         * device refused a malformed request) never proves the operation had no effect (a skewed
         * device may have parsed part of it): it must never join the not-run refusals.
         */
        kind:
          | "gone"
          | "fs_gone"
          | "policy"
          | "error"
          | "denied"
          | "unsettled"
          | "unknown"
          | "invalid"
          | "project_refused";
        message: string;
        /** Present on `project_refused` only: why the project path was refused. */
        refusal?: DeviceProjectRefusal;
      };
    };
/** A response as the device produces it: its body with the envelope's `id`. */
export type DeviceResponse = { type: "res"; id: string } & DeviceResponseBody;
/** The bodies of protocol 10, by the envelope frame that carries them. */
export interface DeviceBodies {
  hello: DeviceHello;
  req: DeviceRequestBody;
  res: DeviceResponseBody;
  event: DeviceConsentChanged | DeviceContainmentChanged | ServiceNetworkAccess;
}
