import { Peer, serveAgent } from "./scale-agent.js";
import { scaleWorker } from "./scale-worker.js";

// The agent of one scale session. stdin and stdout are the controller's SSH session (through the
// socket-activated unit's connection on a reference host): the bootstrap and the whole run use
// them, and there is no listener. The session's end, or SIGTERM from systemd, closes the peer: the
// worker then unwinds its services and processes before the agent exits.
async function main() {
  const peer = new Peer(process.stdin, process.stdout, () => process.stdin.destroy());
  process.once("SIGTERM", () => peer.close());
  await serveAgent(peer, scaleWorker);
}
const code = await main().then(
  () => 0,
  (error: unknown) => {
    // stderr reaches only this host's journal, never the controller's session.
    console.error("Scale agent failed:", error);
    return 1;
  },
);
// Flush the last frame ("closed") before exiting; a session already gone flushes nothing.
await new Promise<void>((resolve) => {
  setTimeout(resolve, 5000).unref();
  process.stdout.once("error", () => resolve());
  process.stdout.end(() => resolve());
});
process.exit(code);
