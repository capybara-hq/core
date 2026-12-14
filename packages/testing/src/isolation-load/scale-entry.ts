import { createInterface } from "node:readline";
import { listenAgent, ScalePortUnavailable, scalePorts } from "./scale-agent.js";
import { scaleWorker } from "./scale-worker.js";

async function main() {
  const input = createInterface({ input: process.stdin });
  const first = await input[Symbol.asyncIterator]().next();
  if (first.done) throw new Error("No bootstrap");
  const { token, serviceHost } = JSON.parse(first.value);
  if (typeof serviceHost !== "boolean") throw new Error("Missing scale role");
  const server = await listenAgent(
    token,
    (peer) => scaleWorker(peer, serviceHost),
    scalePorts.agent,
    serviceHost,
  ).catch(async (error) => {
    if (error instanceof ScalePortUnavailable) {
      await new Promise<void>((resolve) =>
        process.stdout.write(`${JSON.stringify({ unavailable: error.port })}\n`, () => resolve()),
      );
    }
    throw error;
  });
  process.stdout.write(`${JSON.stringify(server.port)}\n`);
  await server.done;
}
process.exit(
  await main().then(
    () => 0,
    () => 1,
  ),
);
