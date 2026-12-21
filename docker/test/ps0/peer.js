const net = require("node:net"),
  fs = require("node:fs"),
  readline = require("node:readline");
fs.chmodSync("/ipc", 0o700);
const path = "/ipc/role";
if (fs.existsSync(path)) fs.unlinkSync(path);
let current;
const server = net.createServer((s) => {
  current = s;
  s.on("data", (b) => process.stdout.write(b));
  s.on("error", () => {});
  s.on("close", () => {
    if (current === s) current = null;
  });
});
server.listen(path, () => {
  fs.chmodSync(path, 0o600);
  console.log("listening");
});
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  if (l === "quit") process.exit(0);
  if (l === "drop") {
    current.destroy();
    return;
  }
  current.write(Buffer.from(l, "hex"));
});
setTimeout(() => process.exit(33), 90000).unref();
