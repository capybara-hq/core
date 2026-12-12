import { type MessagePort, workerData } from "node:worker_threads";
import { createChildIngress } from "./child-ingress.js";
import { createChildSession } from "./child-session.js";
import { IsolatedRpcPeer, MAX_ISOLATED_RPC_IN_FLIGHT, MAX_ISOLATED_RPC_WAITS } from "./rpc.js";
import { workerTransport } from "./worker-transport.js";

const { port, root } = workerData as { port: MessagePort; root: string };
const transport = workerTransport(port);
const ingress = createChildIngress();
const session = createChildSession(
  root,
  (method, payload, options) => peer.call(method, payload, options),
  { raiseReceiveBudget: ingress.raise },
);
const peer: IsolatedRpcPeer = new IsolatedRpcPeer(transport, transport, {
  budget: ingress.budget,
  lease: "accept",
  limits: { inFlight: MAX_ISOLATED_RPC_IN_FLIGHT + MAX_ISOLATED_RPC_WAITS },
  handle: session.handle,
  onClose: () => {
    void session.close().catch(() => {});
  },
});
