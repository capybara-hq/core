import type {
  CapacityView,
  ExtensionSandbox,
  SandboxBackend,
  SandboxProbe,
  SandboxStartOptions,
} from "../backend.js";
import type { EngineRuntime } from "../engine-policy.js";
import { observeNodeSandboxBytes } from "../metrics.js";
import { NodeBudgetReader } from "../node-budget.js";
// Always through this module, never copied here: the tests that mock its functions keep
// intercepting what the backend sends.
import {
  ExtensionSandboxError,
  endSandboxSession,
  probeExtensionSandboxChecks,
  readNodeBudget,
  startExtensionSandbox,
  sweepExtensionSandboxOrphans,
} from "../sandbox.js";

export interface EngineBackendOptions {
  /** `extensionHost.isolation` (restart-only fields, read once). */
  isolation: {
    engineUrl: string;
    runtime?: EngineRuntime | undefined;
    image: string;
    socketDir: string;
    postgresSocket?: string | undefined;
  };
  /** The host incarnation whose launches {@link EngineBackend.endSession} retires. */
  session: string;
  /** `db.url`: the probe checks the PostgreSQL connection the multiplexer will use. */
  databaseUrl: string;
  /** `net.allowInsecureLoopback` as loaded. */
  allowInsecureLoopback: boolean;
  /** A node budget read failed (the reading stays a hint; the guard decides every launch). */
  onCapacityError?: ((err: unknown) => void) | undefined;
}

/**
 * Isolated sandboxes as containers of the restricted Engine API behind the guard (`sandbox.ts`):
 * the guard builds every container from a fixed shape, binds the lane's stage-dir sockets and
 * keeps the node budget.
 */
export class EngineBackend implements SandboxBackend {
  readonly kind = "engine";
  /** The node budget reader, started with the first isolated instance (3.1b). */
  private budget: { reader: NodeBudgetReader; unobserve: () => void } | undefined;
  /** The reader ran when shutdown began: this incarnation may own launches to retire. */
  private sessionOwed = false;

  constructor(private readonly options: EngineBackendOptions) {}

  get stagingDir(): string {
    return this.options.isolation.socketDir;
  }

  probe(): Promise<SandboxProbe> {
    const { isolation } = this.options;
    return probeExtensionSandboxChecks({
      ...isolation,
      databaseUrl: this.options.databaseUrl,
      allowInsecureLoopback: this.options.allowInsecureLoopback,
    });
  }

  start(options: SandboxStartOptions): Promise<ExtensionSandbox> {
    if (options.session !== this.options.session)
      return Promise.reject(new ExtensionSandboxError("Sandbox session does not match the host"));
    const { postgres } = options;
    // the guard binds only a socket of the stage dir: a stream attachment cannot reach it
    if (postgres && postgres.socketPath === undefined)
      return Promise.reject(
        new ExtensionSandboxError("The Engine backend requires the lane's PostgreSQL socket"),
      );
    const { isolation } = this.options;
    return startExtensionSandbox({
      session: this.options.session,
      engineUrl: isolation.engineUrl,
      ...(isolation.runtime && { runtime: isolation.runtime }),
      image: isolation.image,
      packageRoot: options.package.root,
      packageFiles: options.package.files,
      stagingDir: this.stagingDir,
      sandboxId: options.sandboxId,
      ...(postgres?.socketPath !== undefined && { postgresSocket: postgres.socketPath }),
      laneClass: options.laneClass,
      priority: options.priority,
      ...(options.signal !== undefined && { signal: options.signal }),
    });
  }

  /** The guard's node budget for this process, read from the first call until {@link stop}. */
  capacity(): CapacityView {
    if (!this.budget) {
      const { engineUrl } = this.options.isolation;
      const onError = this.options.onCapacityError;
      const reader = new NodeBudgetReader({
        read: () => readNodeBudget(engineUrl),
        ...(onError && { onError }),
      });
      reader.start();
      this.budget = { reader, unobserve: observeNodeSandboxBytes(() => reader.bytes()) };
    }
    return this.budget.reader;
  }

  sweep(): Promise<void> {
    return sweepExtensionSandboxOrphans(this.options.isolation.engineUrl);
  }

  stop(): void {
    if (!this.budget) return;
    this.sessionOwed = true;
    this.budget.reader.stop();
    this.budget.unobserve();
    this.budget = undefined;
  }

  async endSession(): Promise<void> {
    const { session } = this.options;
    if (!this.sessionOwed) return;
    this.sessionOwed = false;
    await endSandboxSession(this.options.isolation.engineUrl, session);
  }
}
