import type { ExecRequest, ExecResult, OperationRules } from "@capybara-hq/plugin-sdk";
import type { FixedRules } from "../../rules/fixed.js";
import type { OverlaySeams } from "../linux-overlay.js";

export interface TrustedLaunchIdentity {
  pid: number;
  token: string;
  /** Linux guardian and its single-launch completion commitment. */
  session?: { sid: number; boot: string; commitment: string };
  /**
   * When the launch happened (wall clock, epoch ms), read by the worker next to its spawn: the
   * launched process started at or just before it. With the pid it identifies that process after a
   * restart (macOS orphan reaping, mac-orphans.ts); a leader at that pid that started later is
   * another process.
   */
  launchedAtMs?: number;
  /** Descendants observed before killing a Darwin tree, including other sessions. */
  tracked?: number[];
  incompleteTree?: boolean;
}

/**
 * One command for the operation worker (trusted construction; macOS and Linux). Every sandboxed
 * command runs through `@anthropic-ai/sandbox-runtime` (Seatbelt on macOS, bubblewrap in the
 * connection's network namespace on Linux) with the configuration {@link runtimeConfig} builds
 * from the operation's `rules` inside the machine's `fixed` rules; `rules.outsideSandbox` runs it
 * unwrapped, with the device program's environment minus every `CAPYBARA_` variable
 * ({@link escalatedEnvironment}). Whether such a call may run (the owner's consent) is decided
 * before the request is built.
 */
export interface MacWorkerRequest {
  /** Connection generation for admission only. The running command owns its own lifetime. */
  launchSignal?: AbortSignal;
  outsideBinding?: string;
  /** Test seam at the final private IPC boundary. */
  beforeExecuteSend?: () => Promise<void>;
  kind: "exec";
  /** The operation's identity (its id and admission deadline, read by the supervisor). */
  deviceId: string;
  tag: string;
  admitBeforeMs: number;
  rules: OperationRules;
  fixed: FixedRules;
  args: Omit<ExecRequest, "tag" | "actor" | "rules" | "background">;
  stateDir: string;
  /** Private per-device receipt prefix, supplied by the durable supervisor only. */
  linuxReceiptPrefix?: string;
  /**
   * The runtime hash this process verified. A sandboxed launch
   * runs only the sealed runtime with exactly this hash; absent, it is refused.
   */
  runtimeHash?: string;
  beforeLaunch: () => Promise<void>;
  onLaunch: (identity: TrustedLaunchIdentity) => Promise<void>;
  onOutput?: (bytes: Buffer, stream?: "stdout" | "stderr") => void | Promise<void>;
  /** Trusted background-only artifact configuration; never decoded from command text. */
  managedOutput?: { outputPath: string; artifactRoot: string; artifactMount?: string };
  onDiagnostic?: (text: string) => void;
  onOutputFlow?: (info: {
    frameBytes: number;
    bufferedBytes: number;
    producerLimit: number;
  }) => void;
  onTreeObserved?: () => void;
  onControl?: (event: "cancelled" | "process-exit") => void;
  onRuntimeReady?: (info: { pid: number; proxyUrl: string }) => Promise<void>;
  /**
   * A test seam (trusted construction): the home and environment whose version managers a
   * sandboxed exec uses (default: this process's own).
   */
  toolHome?: { home: string; env: Record<string, string | undefined> };
  /**
   * The device's sandbox home (`<dir>/home`, `deviceSandboxHome`; trusted construction by the
   * host backend): a sandboxed exec's HOME and XDG base directories, writable for that command.
   * Absent: HOME stays the working directory.
   */
  sandboxHome?: string;
  /**
   * The connection's temporary directory (trusted construction; default: this connection's own,
   * `capybara-op-<deviceId>` in the user's temporary directory, {@link privateTempParent}).
   */
  tempDir?: string;
  /**
   * A device service's launch (trusted construction, `services/mac-launcher.ts`; browser use spec
   * §5): TMPDIR is `tmpDir` (inside the service's state directory, one of its write roots), its
   * `writeRoots` are writable (trusted, `RuntimePlace.serviceWrite`; `rules.writeRoots` stays
   * empty), and the service may bind and reach unix sockets under `unixSockets` (its state
   * directory) and register Chromium's Mach services ({@link macServiceMachRules}); nothing else.
   */
  service?: { tmpDir: string; unixSockets: readonly string[]; writeRoots: readonly string[] };
  /**
   * Linux: the pid of the connection's network namespace holder (`ConnectionNetns`), which
   * every sandboxed command and service of the connection joins (one shared loopback). A
   * sandboxed Linux launch without it is refused.
   */
  linuxNetnsPid?: number;
  /**
   * Linux: the connection's overlay directory (trusted construction; outside every write root).
   * Each write root of a sandboxed command is an overlay whose upper and work directories are made
   * here; the device merges what it vets into the root (`linux-overlay.ts`). Required for a
   * sandboxed Linux command with write roots.
   */
  overlayDir?: string;
  /** Linux: the interpreter of the overlay lister (default `/usr/bin/python3`). */
  pythonPath?: string;
  /**
   * A background command (trusted construction): on Linux its overlay is also merged while it
   * runs, every 2 s. `managedOutput` implies it.
   */
  background?: boolean;
  /** Linux: test seams of the overlay merge. Never set in production. */
  overlaySeams?: OverlaySeams;
  /** Linux: the connection's case-folding answers per write root (`ignoresCase`, probed once). */
  caseFolding?: Map<string, boolean>;
  /**
   * Whether this command's backend still wants a spare worker for its next command (trusted
   * construction; false once the backend is disposed, read again after every step of a spare's
   * start). Absent: it does.
   */
  spareWorker?: () => boolean;
}

export interface MacWorkerHandle {
  ready: Promise<void>;
  completion: Promise<ExecResult>;
  cancel(reason: string, graceMs?: number): Promise<void>;
}

export interface WorkerEventMessage {
  event: string;
  stream: "stdout" | "stderr";
  data: string;
  seq: number;
  text: string;
  frameBytes: number;
  bufferedBytes: number;
  producerLimit: number;
  pids: number[];
  complete: boolean;
}
