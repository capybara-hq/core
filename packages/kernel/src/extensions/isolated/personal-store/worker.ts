import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createChildIngress } from "../child-ingress.js";
import { ISOLATED_PACKAGE_ROOT } from "../child-protocol.js";
import { createChildSession } from "../child-session.js";
import {
  IsolatedRpcPeer,
  MAX_ISOLATED_RPC_IN_FLIGHT,
  MAX_ISOLATED_RPC_WAITS,
  readRpcCredential,
} from "../rpc.js";
import { admitInit, checkTree } from "./admission.js";

// Inlined by the image build, independently of the mount namespace at runtime.
declare const REVIEWED_STORAGE: { entry: string; treeDigest: string };

async function run() {
  const [, , slot, lane] = process.argv;
  if (!slot || !lane || process.argv.length !== 4 || Object.keys(process.env).length)
    throw new Error("Unexpected process inputs");
  const { stdin, stdout } = process;
  // Bring up the libuv pool before TSYNC disables thread creation.
  const tree = await readFile("/app/treeDigest", "utf8");
  if (tree !== REVIEWED_STORAGE.treeDigest) throw new Error("Storage release mismatch");
  createRequire(import.meta.url)("/app/guard.node");
  checkTree(ISOLATED_PACKAGE_ROOT, tree);
  const credential = await readRpcCredential(stdin, AbortSignal.timeout(5000));
  const ingress = createChildIngress();
  const session = createChildSession(
    ISOLATED_PACKAGE_ROOT,
    (method, payload, options) => peer.call(method, payload, options),
    {
      raiseReceiveBudget: ingress.raise,
      acceptTransfers: (limits, handlers) => peer.acceptTransfers(limits, handlers),
    },
  );
  let admitted = false;
  const peer: IsolatedRpcPeer = new IsolatedRpcPeer(stdin, stdout, {
    budget: ingress.budget,
    lease: "accept",
    limits: { inFlight: MAX_ISOLATED_RPC_IN_FLIGHT + MAX_ISOLATED_RPC_WAITS },
    handle(method, payload, signal, terminal) {
      if (!admitted || method === "initialize") {
        if (admitted || method !== "initialize") process.exit(1);
        try {
          admitInit(payload, slot, lane, REVIEWED_STORAGE.entry);
        } catch {
          process.exit(1);
        }
        admitted = true;
      }
      return session.handle(method, payload, signal, terminal);
    },
    onClose: () => process.exit(1),
  });
  stdout.write(credential, () => credential.fill(0));
  stdin.resume();
}
void run().catch(() => process.exit(1));
