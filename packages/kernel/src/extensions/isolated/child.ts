import { createConnection } from "node:net";
import { createChildIngress } from "./child-ingress.js";
import { ISOLATED_PACKAGE_ROOT } from "./child-protocol.js";
import { childFailureDetail, createChildSession } from "./child-session.js";
import { SANDBOX_RPC_SOCKET } from "./engine-policy.js";
import {
  IsolatedRpcPeer,
  MAX_ISOLATED_RPC_IN_FLIGHT,
  MAX_ISOLATED_RPC_WAITS,
  readRpcCredential,
} from "./rpc.js";

async function run() {
  const credential = await readRpcCredential(process.stdin, AbortSignal.timeout(5_000)).finally(
    () => process.stdin.pause(),
  );
  const socket = createConnection(SANDBOX_RPC_SOCKET);
  const ingress = createChildIngress();
  const session = createChildSession(
    ISOLATED_PACKAGE_ROOT,
    (method, payload, options) => peer.call(method, payload, options),
    {
      raiseReceiveBudget: ingress.raise,
      acceptTransfers: (limits, handlers) => peer.acceptTransfers(limits, handlers),
    },
  );
  const peer: IsolatedRpcPeer = new IsolatedRpcPeer(socket, socket, {
    // The kernel peer enforces the shared ingress ledger. This peer protects one lane.
    budget: ingress.budget,
    // the kernel's leased calls (streams, sockets) are renewed by the kernel; this side only
    // honours renewals and can never lease or extend anything itself
    lease: "accept",
    // its own calls, and the waits of its HTTP route invocations, which the kernel counts apart
    limits: { inFlight: MAX_ISOLATED_RPC_IN_FLIGHT + MAX_ISOLATED_RPC_WAITS },
    // a failed call's own error message, sanitized, for the kernel's warn log (never a refusal)
    errorDetail: childFailureDetail,
    handle: session.handle,
    // diagnostics only (#1519): the child's side of a traced call's frame coding
    frameCoding: session.frameCoding,
    onClose: () => {
      void session.close().catch(() => {});
    },
  });
  socket.write(credential, () => credential.fill(0));
}

void run().catch(() => {
  process.exitCode = 1;
});
