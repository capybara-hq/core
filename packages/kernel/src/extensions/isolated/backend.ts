import type { Duplex, Readable, Writable } from "node:stream";
import type { PackageFileDigests } from "../package-files.js";
import type { LaunchPriority, SandboxClass } from "./engine-admission.js";

/**
 * One lane's running sandbox, whatever started it: the lane speaks RPC over `input` / `output`
 * and reads the supervisor diagnostics on `stderr`.
 */
export interface ExtensionSandbox {
  input: Writable;
  output: Readable;
  stderr: Readable;
  /** Settles when the private transport ends. Only `close` acknowledges retirement. */
  exited: Promise<void>;
  close(): Promise<void>;
  /** The guard requests the start made, up to the authenticated socket (diagnostics only). */
  engineRequests?: number;
}

/** A supervisor readiness check, in the order the backend's probe runs them. */
export type SandboxCheck = "guard_reachability" | "engine_runtime" | "image" | "postgres_socket";

/** The outcome of {@link SandboxBackend.probe}: ready, or the first check that failed. */
export type SandboxProbe = { ok: true } | { ok: false; check: SandboxCheck; message: string };

/**
 * The lane's PostgreSQL attachment from its multiplexer: the multiplexer accepts the child's
 * connections from any transport, so a backend that cannot share a Unix socket with the sandbox
 * hands it the child's streams instead.
 */
export interface PgLaneAttachment {
  /** The upstream port the child sees in `.s.PGSQL.<port>`. */
  readonly port: number;
  /** One child connection; the lease-token authentication is the same as on the lane socket. */
  accept(stream: Duplex): void;
  /** The lane's Unix socket (`.pg-<sandbox>.<port>` in the stage dir), which the guard binds. */
  readonly socketPath?: string;
}

export interface SandboxStartOptions {
  /** The lane nonce. */
  sandboxId: string;
  /** The host incarnation. */
  session: string;
  /** The reviewed package tree and the file digests it must match. */
  package: { root: string; files: PackageFileDigests };
  /** The lane's PostgreSQL attachment, or absent for lanes without database access. */
  postgres?: PgLaneAttachment | undefined;
  laneClass: SandboxClass;
  priority: LaunchPriority;
  /** Cancels admission only. The supervisor owns the resulting sandbox lifetime. */
  signal?: AbortSignal | undefined;
}

/**
 * Capacity as the replica sees it, the hint lane scale-up reads before it asks the backend for
 * another sandbox; the backend stays the authority on every start.
 */
export interface CapacityView {
  /** Whether a sandbox of `laneClass` would be admitted for this process now. */
  admits(laneClass: SandboxClass): boolean;
  /** One read now (after a capacity refusal); never rejects. */
  refresh(): Promise<void>;
}

/** Scope supplied by the lane, never by the child. */
export interface LaneContext {
  mode: "registration" | "setupCheck" | "deployment" | "org";
  orgId: string | undefined;
}

/** Only the process operations required by a lane. */
export interface LaneBackend {
  readonly stagingDir?: string;
  start(options: SandboxStartOptions, context: LaneContext): Promise<ExtensionSandbox>;
  capacity(): CapacityView | undefined;
}

/** General supervisors only. Fixed storage slots never qualify an unrelated extension. */
export interface SandboxBackend extends LaneBackend {
  readonly kind: "engine" | "kubernetes";
  /** Shared directory for backends that bind Unix sockets into the sandbox. */
  readonly stagingDir?: string;
  /** Readiness as named checks (the isolation status card); never throws. */
  probe(): Promise<SandboxProbe>;
  /** Start one lane's sandbox. Throws ExtensionSandboxCapacityError / ExtensionSandboxError. */
  start(options: SandboxStartOptions): Promise<ExtensionSandbox>;
  /**
   * Capacity as the replica sees it, its reading started on the first call (with the first
   * isolated instance), or undefined if the backend has none.
   */
  capacity(): CapacityView | undefined;
  /** Replica start: sweep what this deployment's dead replicas left (idempotent, multi-replica safe). */
  sweep(): Promise<void>;
  /** Replica shutdown begins: stop the background capacity reading. {@link endSession} follows. */
  stop(): void;
  /**
   * Replica shutdown, after its lanes closed: retire this incarnation's ownership record. Owed only
   * when the capacity reading was running as shutdown began (the replica placed isolated work).
   */
  endSession(): Promise<void>;
}
