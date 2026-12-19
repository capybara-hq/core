import { randomUUID } from "node:crypto";
import { untilAborted } from "../../until-aborted.js";
import { isolatedConfigFingerprint } from "../effective-config.js";
import {
  type ChildConfigPrepare,
  type ChildConfigRetire,
  ISOLATED_CONFIG_BYTES,
  ISOLATED_CONFIG_VERSIONS,
} from "./child-protocol.js";
import { publishStage, stageStamp } from "./diagnostics.js";
import { ISOLATED_CALL_TIMEOUT_MS } from "./lane-limits.js";
import { IsolatedRpcError, type IsolatedRpcPeer } from "./rpc.js";

export { ISOLATED_CALL_TIMEOUT_MS } from "./lane-limits.js";

export function remainingCallMs(deadlineAt: number): number {
  const remaining = Math.floor(deadlineAt - performance.now());
  if (remaining <= 0) throw new IsolatedRpcError("deadline");
  return Math.min(ISOLATED_CALL_TIMEOUT_MS, remaining);
}

/** The milliseconds left of a leased call before `deadlineAt` (no unary cap). */
export function leaseRemainingMs(deadlineAt: number): number {
  const remaining = Math.floor(deadlineAt - performance.now());
  if (remaining <= 0) throw new IsolatedRpcError("deadline");
  return remaining;
}

type ConfigUpdate = { fingerprint?: string | undefined; done: Promise<void> };

/** The config's key-sorted JSON within its size limit; exported for the `path` benchmarks only. */
export function configJson(config: unknown): string {
  let json: string | undefined;
  try {
    // Match JSON transport semantics while treating record key order as immaterial.
    json = JSON.stringify(config === undefined ? {} : config, (_key, value) => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      );
    });
  } catch {
    throw new IsolatedRpcError("invalid");
  }
  if (json === undefined || Buffer.byteLength(json) > ISOLATED_CONFIG_BYTES)
    throw new IsolatedRpcError("invalid");
  return json;
}

/** Mirrors one child's prepared configs. No data outlives the authenticated lane. */
export class IsolatedLaneConfig {
  private readonly entries = new Map<string, string>();
  /** Reserve versions for admitted calls, including callers that have not received prepare's reply. */
  private readonly calls = new Map<string, number>();
  private current?: string | undefined;
  private updating?: ConfigUpdate | undefined;

  constructor(
    private readonly peer: Pick<IsolatedRpcPeer, "call" | "close">,
    private readonly orgId: string | undefined,
  ) {}

  async withVersion<T>(
    config: unknown,
    signal: AbortSignal,
    invoke: (version: string) => Promise<T>,
    deadlineAt = performance.now() + ISOLATED_CALL_TIMEOUT_MS,
    /** Diagnostics only (#1519): the traced call whose config is fingerprinted. */
    diagnosticCallId?: string,
  ): Promise<T> {
    if (signal.aborted) throw new IsolatedRpcError("cancelled");
    const fingerprintStage = stageStamp(diagnosticCallId);
    const json = configJson(config);
    const fingerprint = isolatedConfigFingerprint(this.orgId, json);
    publishStage(diagnosticCallId, "config-fingerprint", fingerprintStage);
    this.calls.set(fingerprint, (this.calls.get(fingerprint) ?? 0) + 1);
    try {
      const version = await this.acquire(fingerprint, json, signal, deadlineAt);
      signal.throwIfAborted();
      return await invoke(version);
    } catch (error) {
      if (signal.aborted && !(error instanceof IsolatedRpcError))
        throw new IsolatedRpcError("cancelled");
      throw error;
    } finally {
      const remaining = (this.calls.get(fingerprint) ?? 1) - 1;
      if (remaining > 0) this.calls.set(fingerprint, remaining);
      else {
        this.calls.delete(fingerprint);
        this.retireIdle();
      }
    }
  }

  private async acquire(
    fingerprint: string,
    json: string,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<string> {
    for (;;) {
      signal.throwIfAborted();
      const pending = this.updating;
      if (pending !== undefined) {
        try {
          await untilAborted(pending.done, signal);
        } catch (error) {
          if (signal.aborted || pending.fingerprint === fingerprint) throw error;
          // A different invalid config does not keep this call from using its own valid one.
        }
        continue;
      }
      const version = this.entries.get(fingerprint);
      if (version !== undefined) return version;

      // A shared prepare belongs to the lane. Cancelling one waiter must not cancel the others.
      await untilAborted(
        this.update(this.prepare(fingerprint, json, deadlineAt), fingerprint),
        signal,
      );
    }
  }

  private update(operation: Promise<void>, fingerprint?: string): Promise<void> {
    const done = operation.finally(() => {
      this.updating = undefined;
      this.retireIdle();
    });
    this.updating = { fingerprint, done };
    return done;
  }

  private retireIdle(): void {
    if (this.updating || this.entries.size < 2) return;
    const retired = [...this.entries].filter(
      ([key]) => key !== this.current && !this.calls.has(key),
    );
    if (retired.length === 0) return;
    const frame: ChildConfigRetire = {
      orgId: this.orgId,
      retire: retired.map(([, version]) => version),
    };
    const retire = async () => {
      try {
        if ((await this.peer.call("config.retire", frame)) !== null)
          throw new IsolatedRpcError("failed");
        for (const [key] of retired) this.entries.delete(key);
      } catch {
        // The child may have deleted only its copy. Drop the joint cache with the lane.
        this.entries.clear();
        this.peer.close();
      }
    };
    void this.update(retire());
  }

  private async prepare(fingerprint: string, json: string, deadlineAt: number): Promise<void> {
    const retired = [...this.entries].filter(([key]) => !this.calls.has(key));
    if (this.entries.size - retired.length >= ISOLATED_CONFIG_VERSIONS)
      throw new IsolatedRpcError("overloaded");
    const frame: ChildConfigPrepare = {
      orgId: this.orgId,
      version: randomUUID(),
      config: JSON.parse(json) as unknown,
      retire: retired.map(([, version]) => version),
    };
    const timeoutMs = remainingCallMs(deadlineAt);
    try {
      if ((await this.peer.call("config.prepare", frame, { timeoutMs })) !== null)
        throw new IsolatedRpcError("failed");
    } catch (error) {
      // On an ambiguous reply the child may have applied retirement already. Drop the lane.
      if (!(error instanceof IsolatedRpcError)) {
        this.peer.close();
        throw new IsolatedRpcError("failed");
      }
      if (error.code === "deadline" || error.code === "cancelled" || error.code === "failed")
        this.peer.close();
      throw error;
    }
    for (const [key] of retired) this.entries.delete(key);
    this.entries.set(fingerprint, frame.version);
    this.current = fingerprint;
  }
}
