import { monitorEventLoopDelay } from "node:perf_hooks";
import type { RpcFrame } from "./rpc-frame.js";

export const CHILD_LOAD_DIAGNOSTICS = "metrics.loadDiagnostics";

export interface ChildCallTiming {
  callId: string;
  decodeMs: number;
  prepareMs: number;
  handlerMs: number;
  netBrokerMs: number;
  netBrokerCalls: number;
  encodeMs: number;
}

export interface ChildLaneTiming {
  eventLoop: { count: number; p50Ms: number | null; p95Ms: number | null; maxMs: number | null };
  calls: ChildCallTiming[];
}

/** Experiment-only instrumentation for the connector fixture. */
export function childLoadDiagnostics() {
  const loop = monitorEventLoopDelay({ resolution: 1 });
  const byRpcId = new Map<number, string>();
  const byInvocation = new Map<string, ChildCallTiming>();
  let calls: ChildCallTiming[] = [];
  let enabled = false;
  return {
    enable(plugin: string) {
      if (plugin === "isolation-load-connector") enabled = loop.enable();
    },
    close() {
      loop.disable();
    },
    decoded(frame: RpcFrame, elapsedMs: number) {
      if (!enabled || frame.t !== "request" || frame.method !== "invoke") return;
      const value = frame.payload as { invocation?: unknown; args?: { callId?: unknown }[] };
      const callId = value?.args?.[1]?.callId;
      if (typeof value?.invocation !== "string" || typeof callId !== "string") return;
      if (byRpcId.size >= 256) return;
      byRpcId.set(frame.id, value.invocation);
      byInvocation.set(value.invocation, {
        callId,
        decodeMs: elapsedMs,
        prepareMs: 0,
        handlerMs: 0,
        netBrokerMs: 0,
        netBrokerCalls: 0,
        encodeMs: 0,
      });
    },
    encoded(frame: RpcFrame, elapsedMs: number) {
      if (!enabled || (frame.t !== "reply" && frame.t !== "error")) return;
      const id = byRpcId.get(frame.id);
      if (id === undefined) return;
      byRpcId.delete(frame.id);
      const sample = byInvocation.get(id);
      byInvocation.delete(id);
      if (!sample || frame.t !== "reply") return;
      sample.encodeMs = elapsedMs;
      if (calls.length < 256) calls.push(sample);
    },
    invocation(id: string) {
      return byInvocation.get(id);
    },
    read(): ChildLaneTiming {
      const snapshot = {
        eventLoop: {
          count: loop.count,
          p50Ms: loop.count ? loop.percentile(50) / 1e6 : null,
          p95Ms: loop.count ? loop.percentile(95) / 1e6 : null,
          maxMs: loop.count ? loop.max / 1e6 : null,
        },
        calls,
      };
      calls = [];
      loop.reset();
      return snapshot;
    },
  };
}
