import { createConnection } from "node:net";
import { createChildIngress } from "./child-ingress.js";
import { ISOLATED_PACKAGE_ROOT } from "./child-protocol.js";
import { SANDBOX_RPC_SOCKET } from "./engine-policy.js";
import {
  IsolatedRpcError,
  IsolatedRpcPeer,
  MAX_ISOLATED_RPC_IN_FLIGHT,
  MAX_ISOLATED_RPC_WAITS,
  type RpcHandler,
  readRpcCredential,
} from "./rpc.js";

async function run() {
  const credential = await readRpcCredential(process.stdin, AbortSignal.timeout(5_000)).finally(
    () => process.stdin.pause(),
  );
  const socket = createConnection(SANDBOX_RPC_SOCKET);
  const ingress = createChildIngress();
  let session: { handle: RpcHandler; close(): Promise<void> } | undefined;
  let initializing = false;
  let detail: ((error: unknown) => string | undefined) | undefined;
  const send: RpcHandler = (method, payload, signal) => peer.call(method, payload, { signal });
  const handle: RpcHandler = async (method, payload, signal) => {
    if (session) return session.handle(method, payload, signal);
    if (initializing) throw new IsolatedRpcError("refused");
    initializing = true;
    if (method === "pool.initialize") {
      const { createChildPool } = await import("./child-pool.js");
      signal.throwIfAborted();
      session = createChildPool(ISOLATED_PACKAGE_ROOT, payload, send, ingress);
      return { rss: process.memoryUsage.rss() };
    }
    if (method !== "initialize") throw new IsolatedRpcError("refused");
    const { createChildSession, childFailureDetail } = await import("./child-session.js");
    signal.throwIfAborted();
    detail = childFailureDetail;
    session = createChildSession(ISOLATED_PACKAGE_ROOT, (m, p, o) => peer.call(m, p, o), {
      raiseReceiveBudget: ingress.raise,
    });
    return session.handle(method, payload, signal);
  };
  const peer: IsolatedRpcPeer = new IsolatedRpcPeer(socket, socket, {
    // The kernel peer enforces the shared ingress ledger. This peer protects one lane.
    budget: ingress.budget,
    // the kernel's leased calls (streams, sockets) are renewed by the kernel; this side only
    // honours renewals and can never lease or extend anything itself
    lease: "accept",
    // its own calls, and the waits of its HTTP route invocations, which the kernel counts apart
    limits: { inFlight: MAX_ISOLATED_RPC_IN_FLIGHT + MAX_ISOLATED_RPC_WAITS },
    // a failed call's own error message, sanitized, for the kernel's warn log (never a refusal)
    errorDetail: (error) => detail?.(error),
    handle,
    onClose: () => {
      void session?.close().catch(() => {});
    },
  });
  socket.write(credential, () => credential.fill(0));
}

void run().catch(() => {
  process.exitCode = 1;
});
