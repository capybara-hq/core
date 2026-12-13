import { once } from "node:events";
import { createChildIngress } from "../../src/extensions/isolated/child-ingress.js";
import {
  childFailureDetail,
  createChildSession,
} from "../../src/extensions/isolated/child-session.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";

// Same session and framing as child.ts, on private pipes for the test fixture.
if (process.env.TARGET_FIXTURE_PRELOAD) {
  process.send?.("loaded");
  const [root] = await once(process, "message");
  process.chdir(root);
}
const ingress = createChildIngress();
const session = createChildSession(
  process.cwd(),
  (method, payload, options) => peer.call(method, payload, options),
  { raiseReceiveBudget: ingress.raise },
);
const peer: IsolatedRpcPeer = new IsolatedRpcPeer(process.stdin, process.stdout, {
  budget: ingress.budget,
  lease: "accept",
  errorDetail: childFailureDetail,
  handle: session.handle,
  onClose: () => {
    void session.close();
  },
});

process.send?.({ ready: true });
