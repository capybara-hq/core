import { Socket } from "node:net";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";

const socket = new Socket({ fd: 3, readable: true, writable: true });
const session = createChildSession(
  process.argv[2] ?? "",
  (method, payload, opts) => peer.call(method, payload, opts),
  {
    acceptTransfers: (limits, handlers) =>
      peer.acceptTransfers(
        limits,
        new Map(
          [...handlers].map(([method, run]) => [
            method,
            async (value, signal, writer) => {
              const { args } = value as {
                args: { inline?: { params?: Record<string, unknown> } }[];
              };
              const phase = args[0]?.inline?.params?.phase;
              if (phase === "ignore") {
                process.send?.({ phase });
                await new Promise<void>(() => {});
                return;
              }
              await run(value, signal, writer);
              if (phase === "terminal") {
                writer.flush();
                process.send?.({ phase });
                if (!signal.aborted)
                  await new Promise<void>((resolve) =>
                    signal.addEventListener("abort", () => resolve(), { once: true }),
                  );
              }
              process.send?.({ maxRSS: process.resourceUsage().maxRSS });
            },
          ]),
        ),
      ),
  },
);
const peer: IsolatedRpcPeer = new IsolatedRpcPeer(socket, socket, {
  lease: "accept",
  handle: session.handle,
  // as the real child (child.ts): its side of a traced call's frame coding (#1519)
  frameCoding: session.frameCoding,
  onClose: () => void session.close(),
});
process.stdout.write("ready");
