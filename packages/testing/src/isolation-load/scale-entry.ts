import { createInterface } from "node:readline";
import { listenAgent, scalePorts } from "./scale-agent.js";
import { scaleWorker } from "./scale-worker.js";

async function main() {
  const input = createInterface({ input: process.stdin });
  const first = await input[Symbol.asyncIterator]().next();
  if (first.done) throw new Error("No bootstrap");
  const server = await listenAgent(JSON.parse(first.value), scaleWorker, scalePorts.agent);
  process.stdout.write(`${JSON.stringify(server.port)}\n`);
  await server.done;
}
process.exit(
  await main().then(
    () => 0,
    () => 1,
  ),
);
