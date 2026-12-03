import { randomUUID } from "node:crypto";
import type { StaticExtensionManifest } from "@capybara-hq/plugin-sdk";
import { canonicalJson } from "../../tools/canonical-json.js";
import {
  createRpcBudget,
  IsolatedRpcError,
  IsolatedRpcPeer,
  type RpcBudget,
  RpcByteChunk,
} from "./rpc.js";
import { type ExtensionSandboxOptions, startExtensionSandbox } from "./sandbox.js";

export const MAX_ISOLATED_LANES = 4;
const IDLE_MS = 60_000;
const ADMISSION_TIMEOUT_MS = 15_000;
const MAX_CALLS = 32;

type InvocationMode = "org" | "deployment" | "setupCheck";

export interface Invocation {
  orgId?: string | undefined;
  mode: InvocationMode;
  config?: unknown;
  signal?: AbortSignal | undefined;
  toolCall?: unknown;
  cleanup?: Set<() => Promise<unknown> | undefined>;
}
export type BrokerCall = (
  method: string,
  args: unknown[],
  invocation: Invocation,
  signal: AbortSignal,
) => Promise<unknown>;

export interface IsolatedLaneOptions {
  sandbox: Omit<ExtensionSandboxOptions, "signal">;
  entry: string;
  manifest: StaticExtensionManifest;
  configSchemas?: unknown;
  credential: { login: string; url: string };
  rls: "off" | "scoped" | "enforce";
  signal: AbortSignal;
  broker: BrokerCall;
  quota: IsolatedExtensionQuota;
}

export class IsolatedExtensionQuota {
  readonly budget: RpcBudget = createRpcBudget();
  private processes = 0;
  private calls = 0;
  private services = 0;

  process(): () => void {
    if (this.processes >= MAX_ISOLATED_LANES) throw new IsolatedRpcError("overloaded");
    this.processes++;
    return () => {
      this.processes--;
    };
  }

  call(): () => void {
    if (this.calls >= MAX_CALLS) throw new IsolatedRpcError("overloaded");
    this.calls++;
    return () => {
      this.calls--;
    };
  }
  service(): () => void {
    if (this.services >= MAX_CALLS) throw new IsolatedRpcError("overloaded");
    this.services++;
    return () => {
      this.services--;
    };
  }
}

interface Lane {
  rpc: IsolatedRpcPeer;
  close(): Promise<void>;
  calls: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  ready: unknown;
  invocations: Map<string, Invocation>;
}

function envelope(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new IsolatedRpcError("invalid");
  }
  return value as Record<string, unknown>;
}

/** Owns only this revision's authenticated pipes, lanes and live invocation handles. */
export class IsolatedLanes {
  private closed = false;
  private readonly shutdown = new AbortController();
  private readonly lanes = new Map<string, Promise<Lane>>();
  private expected: string | undefined;

  constructor(private readonly options: IsolatedLaneOptions) {}

  async register(): Promise<unknown> {
    const lane = await this.start("registration");
    try {
      this.expected = canonicalJson(lane.ready);
      return lane.ready;
    } finally {
      await lane.close();
    }
  }

  async invoke(callback: string, args: readonly unknown[], scope: Invocation): Promise<unknown> {
    if (this.closed || this.expected === undefined || scope.signal?.aborted) {
      throw new IsolatedRpcError("closed");
    }
    const release = this.options.quota.call();
    let lane: Lane | undefined;
    const invocation = randomUUID();
    const controller = new AbortController();
    const cleanup = new Set<() => Promise<unknown> | undefined>();
    const callSignal = AbortSignal.any([
      controller.signal,
      this.shutdown.signal,
      ...(scope.signal ? [scope.signal] : []),
    ]);
    try {
      lane =
        scope.mode === "setupCheck"
          ? await this.start(scope.mode, scope.orgId, scope.signal)
          : await this.get(scope.mode, scope.orgId);
      clearTimeout(lane.timer);
      lane.calls++;
      lane.invocations.set(invocation, { ...scope, signal: callSignal, cleanup });
      return await lane.rpc.call(
        "invoke",
        { callback, invocation, args, ...(scope.config !== undefined && { config: scope.config }) },
        { signal: callSignal },
      );
    } catch (error) {
      if (
        lane &&
        error instanceof IsolatedRpcError &&
        (error.code === "deadline" || error.code === "cancelled")
      )
        await lane.close();
      throw error;
    } finally {
      controller.abort();
      for (const dispose of cleanup)
        void Promise.resolve()
          .then(dispose)
          .catch(() => {});
      if (lane) {
        lane.invocations.delete(invocation);
        lane.calls--;
        if (scope.mode === "setupCheck") await lane.close();
        else if (lane.calls === 0) {
          const active = lane;
          lane.timer = setTimeout(() => void active.close(), IDLE_MS);
          lane.timer.unref();
        }
      }
      release();
    }
  }

  private get(mode: "org" | "deployment", orgId?: string): Promise<Lane> {
    const key = orgId === undefined ? "deployment" : `org:${orgId}`;
    const existing = this.lanes.get(key);
    if (existing) return existing;
    const opening = this.start(mode, orgId, undefined, () => {
      if (this.lanes.get(key) === opening) this.lanes.delete(key);
    });
    this.lanes.set(key, opening);
    return opening;
  }

  private async start(
    mode: InvocationMode | "registration",
    orgId?: string,
    signal?: AbortSignal,
    removed?: () => void,
  ): Promise<Lane> {
    const release = this.options.quota.process();
    const end = AbortSignal.any([
      this.options.signal,
      this.shutdown.signal,
      ...(signal ? [signal] : []),
    ]);
    const nonce = randomUUID();
    const invocations = new Map<string, Invocation>();
    let close: (() => Promise<void>) | undefined;
    try {
      const { postgresSocket, ...sandboxOptions } = this.options.sandbox;
      const sandbox = await startExtensionSandbox({
        ...sandboxOptions,
        ...(mode === "org" && postgresSocket && { postgresSocket }),
        signal: end,
      });
      let closing: Promise<void> | undefined;
      const rpc = new IsolatedRpcPeer(sandbox.output, sandbox.input, {
        budget: this.options.quota.budget,
        onClose: () => {
          void close?.().catch(() => {});
        },
        handle: async (method, payload, requestSignal) => {
          const binary = payload instanceof RpcByteChunk ? payload : undefined;
          const frame = envelope(binary?.metadata ?? payload);
          const scope = typeof frame.invocation === "string" && invocations.get(frame.invocation);
          if (
            !scope ||
            !Array.isArray(frame.args) ||
            scope.signal?.aborted ||
            (binary && method !== "broker.storage.write")
          ) {
            throw new IsolatedRpcError("refused");
          }
          const release = this.options.quota.service();
          try {
            return await this.options.broker(
              method,
              binary ? [...frame.args, binary.bytes] : frame.args,
              scope,
              AbortSignal.any([requestSignal, end, ...(scope.signal ? [scope.signal] : [])]),
            );
          } finally {
            release();
          }
        },
      });
      close = () => {
        closing ??= Promise.resolve().then(async () => {
          invocations.clear();
          rpc.close();
          try {
            await sandbox.close();
          } finally {
            release();
            removed?.();
          }
        });
        return closing;
      };
      sandbox.stderr.resume();
      void sandbox.exited.then(close, close).catch(() => {});
      const response = envelope(
        await rpc.call(
          "initialize",
          {
            entry: this.options.entry,
            nonce,
            mode,
            ...(orgId && { orgId }),
            ...(mode === "org" && { db: this.options.credential, rls: this.options.rls }),
          },
          { signal: end, timeoutMs: ADMISSION_TIMEOUT_MS },
        ),
      );
      if (
        response.nonce !== nonce ||
        canonicalJson(response.manifest) !== canonicalJson(this.options.manifest) ||
        canonicalJson(response.configSchemas) !== canonicalJson(this.options.configSchemas) ||
        !Array.isArray(response.callbacks)
      ) {
        throw new IsolatedRpcError("refused");
      }
      const ready = response.callbacks;
      if (mode !== "registration" && canonicalJson(ready) !== this.expected) {
        throw new IsolatedRpcError("refused");
      }
      return { rpc, close, calls: 0, ready, invocations };
    } catch (error) {
      if (close) await close().catch(() => {});
      else {
        release();
        removed?.();
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.shutdown.abort();
    await Promise.allSettled(
      [...this.lanes.values()].map(async (opening) => (await opening).close()),
    );
  }
}
