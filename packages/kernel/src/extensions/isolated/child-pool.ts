import { MessageChannel, Worker } from "node:worker_threads";
import { CHILD_INGRESS_UPDATE, childIngressSchema, createChildIngress } from "./child-ingress.js";
import {
  childInvokeSchema,
  poolCallSchema,
  poolInitSchema,
  poolMemberSchema,
} from "./child-protocol.js";
import {
  IsolatedRpcError,
  IsolatedRpcPeer,
  MAX_RPC_LEASE_MS,
  RpcByteChunk,
  type RpcHandler,
} from "./rpc.js";
import { workerTransport } from "./worker-transport.js";

// Prototype ceiling under the standard sandbox's existing PID and memory limits.
const MAX_MEMBERS = 2;

interface Member {
  generation: string;
  worker: Worker;
  peer: IsolatedRpcPeer;
  ready: boolean;
  closing?: Promise<void>;
}

export function createChildPool(
  root: string,
  init: unknown,
  send: RpcHandler,
  ingress: ReturnType<typeof createChildIngress>,
) {
  const parsed = poolInitSchema.safeParse(init);
  if (!parsed.success) throw new IsolatedRpcError("invalid");
  const base = parsed.data;
  if (base.receiveBudget) ingress.raise(base.receiveBudget);
  const members = new Map<string, Member>();
  const live = new Map<string, Member>();
  const callbacks = createChildIngress();
  let closed = false;

  function stop(org: string, member: Member): Promise<void> {
    if (member.closing) return member.closing;
    member.ready = false;
    member.closing = (async () => {
      // Retain the slot until the process has reclaimed the thread, including a failed start.
      await Promise.resolve();
      member.peer.close();
      await member.worker.terminate();
      if (members.get(org) === member) members.delete(org);
    })();
    return member.closing;
  }

  async function attach(orgId: string, generation: string, signal: AbortSignal) {
    if (members.has(orgId)) throw new IsolatedRpcError("refused");
    if (members.size >= MAX_MEMBERS) throw new IsolatedRpcError("overloaded");
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(new URL("./member-worker.js", import.meta.url), {
      workerData: { port: port2, root },
      transferList: [port2],
      resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
      env: {},
      execArgv: [],
    });
    const pipe = workerTransport(port1);
    const peer = new IsolatedRpcPeer(pipe, pipe, {
      budget: callbacks.budget,
      lease: "grant",
      handle(method, payload, signal) {
        const frame = payload instanceof RpcByteChunk ? payload.metadata : payload;
        if (
          !member.ready ||
          !frame ||
          typeof frame !== "object" ||
          !("invocation" in frame) ||
          typeof frame.invocation !== "string" ||
          live.get(frame.invocation) !== member
        )
          throw new IsolatedRpcError("refused");
        return send(method, payload, signal);
      },
      onClose: () => stop(orgId, member),
    });
    const member: Member = { generation, worker, peer, ready: false };
    members.set(orgId, member);
    worker.once("error", () => peer.close());
    worker.once("exit", () => peer.close());
    try {
      const registration = await peer.call(
        "initialize",
        { ...base, orgId, mode: "org" },
        { signal },
      );
      if (member.closing || signal.aborted) throw new IsolatedRpcError("closed");
      member.ready = true;
      return registration;
    } catch (error) {
      await stop(orgId, member);
      throw error;
    }
  }

  async function close() {
    closed = true;
    await Promise.all([...members].map(([org, member]) => stop(org, member)));
  }

  const handle: RpcHandler = async (method, payload, signal) => {
    if (closed || signal.aborted) throw new IsolatedRpcError("closed");
    if (method === "dispose") {
      await close();
      return null;
    }
    if (method === CHILD_INGRESS_UPDATE) {
      const budget = childIngressSchema.parse(payload);
      ingress.raise(budget);
      await Promise.all(
        [...members.values()]
          .filter((m) => m.ready)
          .map((m) => m.peer.call(method, budget, { signal })),
      );
      return null;
    }
    if (method === "pool.attach" || method === "pool.detach") {
      const target = poolMemberSchema.safeParse(payload);
      if (!target.success) throw new IsolatedRpcError("invalid");
      const { orgId, generation } = target.data;
      if (method === "pool.attach") return attach(orgId, generation, signal);
      const member = members.get(orgId);
      if (!member || member.generation !== generation) throw new IsolatedRpcError("refused");
      await stop(orgId, member);
      return null;
    }
    if (method !== "pool.call") throw new IsolatedRpcError("refused");
    const call = poolCallSchema.safeParse(payload);
    if (!call.success) throw new IsolatedRpcError("invalid");
    const { orgId, generation, method: inner, payload: value } = call.data;
    const member = members.get(orgId);
    if (!member?.ready || member.generation !== generation) throw new IsolatedRpcError("refused");
    if (inner !== "invoke") return member.peer.call(inner, value, { signal });
    const frame = childInvokeSchema.safeParse(value);
    if (!frame.success) throw new IsolatedRpcError("invalid");
    const id = frame.data.invocation;
    if (live.has(id)) throw new IsolatedRpcError("refused");
    live.set(id, member);
    try {
      const result = await member.peer.call(inner, value, {
        signal,
        lease: { hardMs: MAX_RPC_LEASE_MS },
      });
      if (!member.ready || signal.aborted) throw new IsolatedRpcError("closed");
      return result;
    } finally {
      live.delete(id);
    }
  };
  return { handle, close };
}
