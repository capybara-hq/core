import { ISOLATED_PACKAGE_ROOT } from "./child-protocol.js";
import { createChildSession } from "./child-session.js";
import { IsolatedRpcPeer } from "./rpc.js";

const session = createChildSession(
  ISOLATED_PACKAGE_ROOT,
  (method, payload, options) => peer.call(method, payload, options),
  { report: (line) => process.stderr.write(line) },
);
const peer: IsolatedRpcPeer = new IsolatedRpcPeer(process.stdin, process.stdout, {
  handle: session.handle,
  onClose: () => {
    void session.close().catch(() => {});
  },
});
