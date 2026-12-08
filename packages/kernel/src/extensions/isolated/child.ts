import { ISOLATED_PACKAGE_ROOT } from "./child-protocol.js";
import { createChildSession } from "./child-session.js";
import { IsolatedRpcPeer, MAX_ISOLATED_RPC_IN_FLIGHT } from "./rpc.js";

const session = createChildSession(ISOLATED_PACKAGE_ROOT, (method, payload, options) =>
  peer.call(method, payload, options),
);
const peer: IsolatedRpcPeer = new IsolatedRpcPeer(process.stdin, process.stdout, {
  // The kernel peer enforces the selected lane class. The child accepts any configured class.
  limits: { inFlight: MAX_ISOLATED_RPC_IN_FLIGHT },
  handle: session.handle,
  onClose: () => {
    void session.close().catch(() => {});
  },
});
