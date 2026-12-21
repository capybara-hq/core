// Runs in a disposable role container. Read the slot's actual HELLO after every disconnect.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { on } from "node:events";
import { chmodSync, readFileSync } from "node:fs";
import { createServer } from "node:net";

const nonce = () => randomBytes(16).toString("hex");
const session = nonce();
const slot = process.argv[2];
const digest = readFileSync("/app/treeDigest", "utf8");
const server = createServer();
const connections = on(server, "connection");
const path = "/ipc/role";
server.listen(path, () => chmodSync(path, 0o600));
let boot;
let receipt = ["-"];
const seen = new Set();

async function connect() {
  const {
    value: [socket],
  } = await connections.next();
  const source = socket[Symbol.asyncIterator]();
  let data = Buffer.alloc(0);
  async function read(n) {
    while (data.length < n) {
      const chunk = await source.next();
      assert(!chunk.done);
      data = Buffer.concat([data, chunk.value]);
    }
    const result = data.subarray(0, n);
    data = data.subarray(n);
    return result;
  }
  async function line() {
    let text = "";
    while (text.length < 512) {
      const byte = (await read(1))[0];
      if (byte === 10) return text;
      text += String.fromCharCode(byte);
    }
    throw new Error("Long control frame");
  }
  async function eof() {
    assert(data.length === 0);
    assert((await source.next()).done);
  }
  const fields = (await line()).split(" ");
  boot ??= fields[6];
  const id = fields[7];
  assert(/^[a-f0-9]{32}$/.test(boot) && /^[a-f0-9]{32}$/.test(id) && !seen.has(id));
  seen.add(id);
  assert(
    fields.join(" ") ===
      ["PS1", "HELLO", "trial", "api", slot, digest, boot, id, ...receipt].join(" "),
  );
  return { socket, id, line, read, eof };
}

let phase = "refuse wrong boot";
async function run() {
  const bad = await connect();
  bad.socket.write(
    `PS1 START ${nonce()} ${bad.id} ${nonce()} ${session} ${randomUUID()} ${nonce() + nonce()}\n`,
  );
  await bad.eof();
  for (const action of ["wrong-nonce", "disconnect", "exit", "malformed", "reuse"]) {
    phase = action;
    const { socket, id, line, read, eof } = await connect();
    const lane = action === "exit" ? "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" : randomUUID();
    receipt = [nonce(), session, lane, nonce() + nonce()];
    const tuple = [boot, id, ...receipt].join(" ");
    socket.write(`PS1 START ${tuple}\n`);
    assert((await line()) === `PS1 STARTED ${tuple}`);
    const key = randomBytes(32);
    socket.write(key);
    assert((await read(32)).equals(key));
    if (action === "malformed") {
      socket.write(Buffer.alloc(4, 255));
      await eof();
      continue;
    }
    const payload = {
      mode: slot === "control" ? "registration" : "deployment",
      entry: "index.mjs",
      nonce: action === "wrong-nonce" ? randomUUID() : lane,
    };
    const json = Buffer.from(
      JSON.stringify({ v: 1, t: "request", method: "initialize", id: 1, timeoutMs: 3000, payload }),
    );
    const header = Buffer.alloc(4);
    header.writeUInt32BE(json.length);
    socket.write(Buffer.concat([header, json]));
    // Invalid initialization must never reach the fixture's import marker.
    if (action === "wrong-nonce") {
      await eof();
      continue;
    }
    assert((await read(1))[0] === 33);
    const length = (await read(4)).readUInt32BE();
    assert(length > 0 && length < 1024 * 1024);
    const result = JSON.parse((await read(length)).toString());
    assert(
      result.t === "reply" && result.payload.nonce === lane && result.payload.callbacks.length > 0,
    );
    if (action === "exit") {
      // Wake the fixture's exit handler without completing another RPC header.
      socket.write(Buffer.alloc(1));
      await eof();
    } else socket.destroy();
  }
  phase = "idle liveness";
  let previous;
  for (const action of ["valid", "replay", "trailing", "valid"]) {
    const { socket, id, line, eof } = await connect();
    const tuple = [boot, id, nonce()].join(" ");
    const ping = `PS1 PING ${tuple}\n`;
    socket.end(action === "replay" ? previous : action === "trailing" ? `${ping}x` : ping);
    if (slot === "control" && action === "valid") assert((await line()) === `PS1 PONG ${tuple}`);
    await eof();
    previous = ping;
  }
  phase = "final retirement";
  (await connect()).socket.destroy();
  server.close();
  await connections.return();
}

const deadline = setTimeout(() => process.exit(90), 20000);
await run().catch(() => {
  console.error("Lifecycle check failed", phase);
  process.exit(91);
});
clearTimeout(deadline);
