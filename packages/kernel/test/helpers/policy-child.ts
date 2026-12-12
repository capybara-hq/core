import { createChildIngress } from "../../src/extensions/isolated/child-ingress.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";

// Same session and framing as child.ts, on private pipes for the test fixture.
const ingress = createChildIngress();
const session = createChildSession(
  process.cwd(),
  (method, payload, options) => peer.call(method, payload, options),
  { raiseReceiveBudget: ingress.raise },
);
const peer: IsolatedRpcPeer = new IsolatedRpcPeer(process.stdin, process.stdout, {
  budget: ingress.budget,
  handle: session.handle,
  onClose: () => {
    void session.close();
  },
});
