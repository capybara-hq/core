import {
  decodeServiceNetworkAck,
  encodeServiceNetworkEnvelope,
  type ServiceNetworkSnapshot,
} from "@capybara-hq/plugin-sdk";
import type { ReceiptTiming } from "../../deadlines.js";
import { acquireSealedRuntime } from "../../exec/runtime-source.js";
import { createNetworkProxy, loadNetworkGuard } from "../network-proxy.js";
import { NetworkScopes } from "../network-scopes.js";
import { exchangeMessage } from "./transport.js";
import { type Running, ServiceNotRunningError, type SupervisorContext } from "./types.js";

type NetworkGuard = Awaited<ReturnType<typeof loadNetworkGuard>>;
type ServiceNetworkFrame = Parameters<typeof encodeServiceNetworkEnvelope>[0];

async function loadSealedNetworkGuard(runtimeHash: string | undefined): Promise<NetworkGuard> {
  const runtime = await acquireSealedRuntime(runtimeHash);
  try {
    const file = runtime.stagedFile("dist/sandbox/resolved-address-guard.js");
    if (!file) throw Error("Missing verified sandbox network guard");
    return await loadNetworkGuard(file);
  } finally {
    runtime.release();
  }
}

async function sendNetworkFrame(
  ctx: SupervisorContext,
  name: string,
  r: Running,
  generation: number,
  frame: ServiceNetworkFrame,
  lease: AbortSignal,
  beforeSend: () => void,
  signal: AbortSignal,
) {
  const wait = AbortSignal.any([signal, lease, AbortSignal.timeout(5000)]);
  const conn = await ctx.dial(r, wait);
  try {
    wait.throwIfAborted();
    const body = encodeServiceNetworkEnvelope(frame);
    // Dialing can outlast one binding. No control bytes have been sent yet.
    beforeSend();
    const reply = await exchangeMessage(name, conn, body, {
      signal: wait,
      timeoutMs: 5000,
    });
    const ack = decodeServiceNetworkAck(reply, frame);
    if (
      !ack ||
      r.stopping ||
      ctx.running.get(name) !== r ||
      generation !== ctx.getNetworkGeneration()
    )
      throw Error("Service did not confirm network replacement");
    return ack;
  } finally {
    conn.destroy();
  }
}

export function syncServiceNetwork(
  ctx: SupervisorContext,
  snapshot: ServiceNetworkSnapshot,
  timing: ReceiptTiming,
  signal: AbortSignal,
) {
  const generation = ctx.getNetworkGeneration();
  const name = snapshot.service;
  const target = ctx.running.get(name);
  return ctx.serialize(name, async () => {
    signal.throwIfAborted();
    const epoch = ctx.o.networkEpoch;
    const r = ctx.running.get(name);
    if (
      !epoch ||
      generation !== ctx.getNetworkGeneration() ||
      !r ||
      target !== r ||
      r.stopping ||
      r.spec.host
    )
      throw new ServiceNotRunningError(name);
    r.scopes ??= new NetworkScopes(ctx.o.deviceDir, name, epoch, () => {
      // Retire only this process. A late callback never stops a new launch of the same name.
      if (ctx.running.get(name) !== r || r.stopping) return;
      r.stopping = true;
      r.retiring = r.proc.stop(0).then(() => r.gone);
      void r.retiring.catch(() => ctx.o.warn?.("Could not verify browser retirement"));
    });
    const scopes = r.scopes;
    let guard: NetworkGuard | undefined;
    const abort = () => scopes.reset();
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await scopes.sync(
        snapshot,
        timing,
        async (hosts, live, identity) => {
          if (!guard) guard = await loadSealedNetworkGuard(ctx.o.runtimeHash?.());
          if (!live()) throw Error("Service network expired");
          return createNetworkProxy(
            hosts,
            r.launchNetwork ?? { allowlist: [] },
            guard,
            live,
            undefined,
            undefined,
            (authority) => ctx.networkAccess.reserve(identity(authority)),
          );
        },
        (frame, lease, beforeSend) =>
          sendNetworkFrame(ctx, name, r, generation, frame, lease, beforeSend, signal),
        ctx.o.dialLoopback,
      );
    } finally {
      signal.removeEventListener("abort", abort);
    }
  });
}
