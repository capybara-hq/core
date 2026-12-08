import { createConnection } from "node:net";
import { childLoadDiagnostics } from "./child-load-diagnostics.js";
import { ISOLATED_PACKAGE_ROOT } from "./child-protocol.js";
import { createChildSession } from "./child-session.js";
import { SANDBOX_RPC_SOCKET } from "./engine-policy.js";
import { IsolatedRpcPeer, MAX_ISOLATED_RPC_IN_FLIGHT, readRpcCredential } from "./rpc.js";

async function run() {
  const credential = await readRpcCredential(process.stdin, AbortSignal.timeout(5_000)).finally(
    () => process.stdin.pause(),
  );
  const socket = createConnection(SANDBOX_RPC_SOCKET);
  const diagnostics = childLoadDiagnostics();
  const session = createChildSession(
    ISOLATED_PACKAGE_ROOT,
    (method, payload, options) => peer.call(method, payload, options),
    { diagnostics },
  );
  const peer: IsolatedRpcPeer = new IsolatedRpcPeer(socket, socket, {
    // The kernel peer enforces the selected lane class. The child accepts any configured class.
    limits: { inFlight: MAX_ISOLATED_RPC_IN_FLIGHT },
    handle: session.handle,
    experimentDecode: diagnostics.decoded,
    experimentEncode: diagnostics.encoded,
    onClose: () => {
      diagnostics.close();
      void session.close().catch(() => {});
    },
  });
  socket.write(credential, () => credential.fill(0));
}

void run().catch(() => {
  process.exitCode = 1;
});
