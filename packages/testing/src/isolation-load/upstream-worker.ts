import { startMeasuredMcp } from "./upstream-diagnostics.js";

const output = process.argv[2];
if (!output) throw new Error("Missing output path");
const mcp = await startMeasuredMcp(output);
let stopping = false;
process.on("message", (message) => {
  if (message !== "stop" || stopping) return;
  stopping = true;
  void mcp.stop().then(() => process.disconnect?.());
});
process.send?.({ url: mcp.url });
