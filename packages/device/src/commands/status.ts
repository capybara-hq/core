import {
  type ConnectionInfo,
  connectionLine,
  machineDirOfConnection,
  resolveConnection,
  scanConnections,
} from "../connections.js";
import { ConsentStore, type SignedBy } from "../consent/consent-store.js";
import { queryControl } from "../control/client.js";
import { controlSocketPath, type LiveStatus } from "../control/protocol.js";
import { controlUnavailableReason } from "../control/server.js";
import { KeyStore, type PinnedKeyView } from "../keys/key-store.js";
import { type RecordedDirectory, SignedStore } from "../keys/signed-store.js";
import { type ProcessChecks, readRunningPid } from "../pid.js";
import { hasLoginService } from "../service/installed.js";
import { deviceWorkspace } from "../state.js";

/** How long `status` waits for the running program to answer on its control socket. */
export const STATUS_CONTROL_TIMEOUT_MS = 500;

export interface StatusOptions extends ProcessChecks {
  /** The running program's pid for a connection directory, if any (default: the pid file, checked against the process). */
  running?: (stateDir: string) => number | undefined;
}

/** What the running program says of itself over the control socket, or why it cannot. */
type Control =
  | { control: "ok"; live: LiveStatus }
  | { control: "absent"; live: null }
  | { control: "unavailable"; controlReason: string; live: null };

/** A light shape check of the runner's answer before it is printed. */
function isLiveStatus(v: unknown): v is LiveStatus {
  if (v === null || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  return (
    typeof s.pid === "number" &&
    typeof s.connection === "string" &&
    typeof s.deviceId === "string" &&
    typeof s.since === "string"
  );
}

async function controlState(stateDir: string, opts: StatusOptions): Promise<Control> {
  let answer: unknown;
  try {
    answer = await queryControl(stateDir, "status", STATUS_CONTROL_TIMEOUT_MS);
  } catch (e) {
    return { control: "unavailable", controlReason: (e as Error).message, live: null };
  }
  if (isLiveStatus(answer)) return { control: "ok", live: answer };
  // an answer of another shape is treated as no answer
  const pid = opts.running ? opts.running(stateDir) : readRunningPid(stateDir, opts);
  if (pid === undefined) return { control: "absent", live: null };
  // a program runs but does not answer: say why when it is visible from here (decision 3)
  return {
    control: "unavailable",
    controlReason:
      controlUnavailableReason(stateDir) ??
      `the running program (pid ${pid}) does not answer on its control socket`,
    live: null,
  };
}

/** One connection as `status --json` shows it. Never the credential. */
export type ConnectionStatusJson = {
  deviceId: string;
  orgId: string;
  orgName: string | null;
  deviceName: string | null;
  url: string;
  host: string;
  /** The device's own directory (`~/.capybara/devices/<deviceId>`). */
  dir: string;
  /** The device's workspace, also the free-mode write root (`~/.capybara/workspace/<deviceId>`). */
  workspace: string;
  serviceInstalled: boolean;
  /** Absolute path of this connection's control socket; clients read it only from here. */
  controlSocket: string;
  /** The owner's consent on this machine for this connection, read only. */
  consent: ConsentStatus;
  /** The signing keys pinned for this connection and the project directories they recorded. */
  keys: KeysStatus;
} & Control;

/** The pinned keys as `status` shows them (read only). */
export type KeysStatus =
  | {
      /** Epoch milliseconds of the enrollment (`login`, `keys add`); null without keys. */
      enrolledAt: number | null;
      keys: PinnedKeyView[];
      /**
       * Keys removed within this enrollment: each still verifies the remembered approvals it
       * signed before `removedAt` (epoch milliseconds), nothing else.
       */
      retired: (PinnedKeyView & { removedAt: number })[];
      /** Project directories recorded from signed statements. */
      directories: Pick<RecordedDirectory, "root" | "keyId" | "issuedAt">[];
    }
  | { unreadable: string };

/** The consent as `status` shows it (never changed by `status`). */
export type ConsentStatus =
  | {
      outsideSandbox: "on" | "off" | "never";
      hostServices: "on" | "off" | "never";
      /**
       * The host services approved, each with the digest of the files and the entry approved, and
       * the key that signed the approval when it came from a signed statement.
       */
      services: {
        id: string;
        digest: string;
        entry: string;
        allowedAt: string;
        signedBy?: SignedBy;
      }[];
      /** The switches a signed statement turned on, with the key that signed it. */
      signedBy?: { outsideSandbox?: SignedBy; hostServices?: SignedBy };
    }
  | { unreadable: string };

export interface MachineStatusJson {
  connections: ConnectionStatusJson[];
  unreadable: Array<{ deviceId: string; reason: string }>;
}

/** The consent of a connection, read without creating or changing anything. */
function consentStatus(c: ConnectionInfo): ConsentStatus {
  try {
    const f = new ConsentStore(c.stateDir).readFile();
    return {
      outsideSandbox: f.outsideSandbox,
      hostServices: f.hostServices,
      services: f.services.map((x) => ({ ...x })),
      ...(f.signedBy && { signedBy: { ...f.signedBy } }),
    };
  } catch (e) {
    return { unreadable: (e as Error).message };
  }
}

/** The pinned keys of a connection, read without changing anything. */
async function keysStatus(c: ConnectionInfo): Promise<KeysStatus> {
  try {
    const store = new KeyStore(c.stateDir);
    const file = store.read();
    return {
      enrolledAt: file?.enrolledAt ?? null,
      keys: await store.views(),
      retired: await store.retiredViews(),
      directories: new SignedStore(c.stateDir)
        .read()
        .directories.map((d) => ({ root: d.root, keyId: d.keyId, issuedAt: d.issuedAt })),
    };
  } catch (e) {
    return { unreadable: (e as Error).message };
  }
}

const signer = (s: SignedBy | undefined) =>
  s === undefined ? "" : ` (signed by ${s.clientName} ${s.fingerprint})`;

/** The key lines of `status -c <connection>`. */
export function keysLines(s: KeysStatus): string[] {
  if ("unreadable" in s) return [`  signing keys:        unreadable (${s.unreadable})`];
  return [
    ...(s.keys.length === 0
      ? ["  signing keys:        none (widening approvals are refused; capybara-device keys add)"]
      : s.keys.map(
          (k, i) =>
            `${i === 0 ? "  signing keys:        " : "                       "}${k.clientName} ${k.fingerprint} (${k.keyId})`,
        )),
    ...s.retired.map(
      (k, i) =>
        `${i === 0 ? "  retired keys:        " : "                       "}${k.clientName} ${k.fingerprint} (${k.keyId}, removed ${new Date(k.removedAt).toISOString()}; keeps only what it approved before)`,
    ),
    ...(s.enrolledAt === null
      ? []
      : [`  enrolled:            ${new Date(s.enrolledAt).toISOString()}`]),
    ...s.directories.map(
      (d, i) =>
        `${i === 0 ? "  signed projects:     " : "                       "}${d.root} (key ${d.keyId}, ${new Date(d.issuedAt).toISOString()})`,
    ),
  ];
}

/** The consent lines of `status -c <connection>`. */
export function consentLines(s: ConsentStatus): string[] {
  if ("unreadable" in s) return [`  consent:      unreadable (${s.unreadable})`];
  return [
    `  outside the sandbox: ${s.outsideSandbox}${signer(s.signedBy?.outsideSandbox)}`,
    `  host services:       ${s.hostServices}${signer(s.signedBy?.hostServices)}`,
    ...(s.services.length === 0
      ? ["  approved services:   none"]
      : s.services.map(
          (x, i) =>
            `${i === 0 ? "  approved services:   " : "                       "}${x.id} (${x.entry}, ${x.digest}, ${x.allowedAt})${signer(x.signedBy)}`,
        )),
  ];
}

async function connectionStatus(
  c: ConnectionInfo,
  opts: StatusOptions & { home: string; platform: NodeJS.Platform },
): Promise<ConnectionStatusJson> {
  const base = {
    deviceId: c.deviceId,
    orgId: c.orgId,
    orgName: c.orgName,
    deviceName: c.deviceName,
    url: c.url,
    host: c.host,
    dir: c.workDir,
    workspace: workspaceOf(c),
    consent: consentStatus(c),
    keys: await keysStatus(c),
  };
  try {
    const control = await controlState(c.stateDir, opts);
    return {
      ...base,
      serviceInstalled: hasLoginService(opts.home, opts.platform, c.deviceId),
      controlSocket: controlSocketPath(c.stateDir),
      ...control,
    };
  } catch (e) {
    // one connection that cannot be examined never hides the others
    return {
      ...base,
      serviceInstalled: false,
      controlSocket: "",
      control: "unavailable",
      controlReason: `status failed: ${(e as Error).message}`,
      live: null,
    };
  }
}

function stateWord(c: Control): string {
  if (c.control === "absent") return "stopped";
  if (c.control === "unavailable") return `no live status (${c.controlReason})`;
  return c.live.connection;
}

/**
 * `status`: without a selector, every connection of this machine (one line each, or
 * {@link MachineStatusJson}); with one, the detail of that connection. Exit 0 when a connection is
 * shown, 1 when there is none or the selector names none.
 */
export async function status(
  machineDir: string,
  selector: string | undefined,
  json: boolean,
  out: (line: string) => void,
  err: (line: string) => void,
  opts: StatusOptions & { home: string; platform: NodeJS.Platform },
): Promise<number> {
  if (selector !== undefined) {
    let c: ConnectionInfo;
    try {
      c = resolveConnection(selector, machineDir);
    } catch (e) {
      err((e as Error).message);
      return 1;
    }
    const s = await connectionStatus(c, opts);
    if (json) {
      out(JSON.stringify(s));
    } else {
      out(
        [
          "Connected.",
          `  deployment:   ${c.url}`,
          `  organization: ${c.orgName === null ? c.orgId : `${c.orgName} (${c.orgId})`}`,
          `  device:       ${c.deviceName === null ? c.deviceId : `${c.deviceName} (${c.deviceId})`}`,
          `  directory:    ${c.workDir}`,
          `  workspace:    ${s.workspace}`,
          `  service:      ${s.serviceInstalled ? "installed" : "not installed"}`,
          `  running:      ${runningLine(s)}`,
          ...consentLines(s.consent),
          ...keysLines(s.keys),
        ].join("\n"),
      );
    }
    return 0;
  }
  let scan: ReturnType<typeof scanConnections>;
  try {
    scan = scanConnections(machineDir);
  } catch (e) {
    err((e as Error).message);
    return 1;
  }
  const { readable, unreadable } = scan;
  if (readable.length === 0 && unreadable.length === 0) {
    out(
      json
        ? JSON.stringify({ connections: [], unreadable: [] } satisfies MachineStatusJson)
        : "No connection. Run capybara-device login --url <url>.",
    );
    return 1;
  }
  const connections = await Promise.all(readable.map((c) => connectionStatus(c, opts)));
  if (json) {
    out(JSON.stringify({ connections, unreadable } satisfies MachineStatusJson));
  } else {
    readable.forEach((c, i) => {
      const s = connections[i] as ConnectionStatusJson;
      out(`${connectionLine(c)} · ${stateWord(s)}`);
    });
    for (const u of unreadable) out(`${u.deviceId}: unreadable (${u.reason})`);
  }
  return readable.length > 0 ? 0 : 1;
}

/** The workspace of a connection, computed as the program does. */
function workspaceOf(c: ConnectionInfo): string {
  try {
    return deviceWorkspace(machineDirOfConnection(c.stateDir), c.deviceId);
  } catch {
    return "";
  }
}

function runningLine(c: Control): string {
  if (c.control === "absent") return "no";
  if (c.control === "unavailable") return `yes (no live status: ${c.controlReason})`;
  const l = c.live;
  const reason = l.offlineReason === undefined ? "" : `: ${l.offlineReason}`;
  return `yes, pid ${l.pid}, ${l.connection}${reason} since ${l.since}`;
}
