import { renameSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createChildIngress } from "./child-ingress.js";
import { ISOLATED_PACKAGE_ROOT } from "./child-protocol.js";
import { createChildSession } from "./child-session.js";
import { SANDBOX_RPC_SOCKET } from "./engine-policy.js";
import { IsolatedRpcPeer, MAX_ISOLATED_RPC_IN_FLIGHT, readRpcCredential } from "./rpc.js";

// Diagnostic replay only. The CI sampler reads this from the lane's mount namespace.
function sampleEventLoop() {
  const delay = monitorEventLoopDelay({ resolution: 1 });
  delay.enable();
  setInterval(() => {
    const at = performance.timeOrigin + performance.now();
    const sample = {
      at,
      count: delay.count,
      p50: delay.percentile(50) / 1e6,
      p99: delay.percentile(99) / 1e6,
      max: delay.max / 1e6,
    };
    delay.reset();
    try {
      writeFileSync("/tmp/cil-event-loop.next", JSON.stringify(sample));
      renameSync("/tmp/cil-event-loop.next", "/tmp/cil-event-loop.json");
    } catch {
      // A diagnostic file must never interfere with serving.
    }
  }, 1_000).unref();
}

async function run() {
  sampleEventLoop();
  const credential = await readRpcCredential(process.stdin, AbortSignal.timeout(5_000)).finally(
    () => process.stdin.pause(),
  );
  const socket = createConnection(SANDBOX_RPC_SOCKET);
  const ingress = createChildIngress();
  const session = createChildSession(
    ISOLATED_PACKAGE_ROOT,
    (method, payload, options) => peer.call(method, payload, options),
    { raiseReceiveBudget: ingress.raise },
  );
  const peer: IsolatedRpcPeer = new IsolatedRpcPeer(socket, socket, {
    // The kernel peer enforces the shared ingress ledger. This peer protects one lane.
    budget: ingress.budget,
    limits: { inFlight: MAX_ISOLATED_RPC_IN_FLIGHT },
    handle: session.handle,
    onClose: () => {
      void session.close().catch(() => {});
    },
  });
  socket.write(credential, () => credential.fill(0));
}

void run().catch(() => {
  process.exitCode = 1;
});
