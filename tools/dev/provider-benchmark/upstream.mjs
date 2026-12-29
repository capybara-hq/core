import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { key, paths, payload, serve } from "./controls.mjs";
import { loadFixture, sha } from "./identity.mjs";

export function checkListing(provider, page, json, models) {
  if (provider !== "bailian") return assert.deepEqual(json, models);
  const all = page === "lookup" ? models.filter((x) => x.model === "qwen-flash") : models;
  const n = page === 2 ? 2 : 1;
  const size = page === "helper" ? 1 : 200;
  assert(all.length > (n - 1) * size);
  assert.equal(json.success, true);
  assert.deepEqual(json.output, {
    total: all.length,
    page_no: n,
    page_size: size,
    models: all.slice((n - 1) * size, n * size),
  });
}

function frames(provider, sse) {
  const bailian = provider === "bailian";
  assert.equal(sse.length, bailian ? 5 : 8);
  const items = sse.map(({ event, data }, i) => {
    assert.equal(event, bailian ? "result" : undefined);
    if (!bailian && i === 7) {
      assert.equal(data, "[DONE]");
      return null;
    }
    return JSON.parse(data);
  });
  if (bailian) {
    for (const [i, item] of items.entries()) {
      const choice = item.output.choices[0];
      assert.equal(choice.message.role, "assistant");
      assert.equal(choice.finish_reason, i === 4 ? "stop" : "null");
      assert.deepEqual(item.usage, { input_tokens: 30, output_tokens: 9, total_tokens: 39 });
    }
  } else {
    assert.equal(items[0].choices[0].delta.role, "assistant");
    assert.equal(items[5].choices[0].finish_reason, "stop");
    assert.equal(items[6].usage.prompt_tokens, 25);
    assert.equal(items[6].usage.completion_tokens, 8);
  }
  return sse.map(({ event, data }) => `${event ? "event: result\n" : ""}data: ${data}\n\n`);
}

function checkPostBody(provider, model, kind, raw, body, headers) {
  assert.equal(sha(raw), payload(provider, kind));
  assert.equal(body.model, model);
  if (provider === "bailian") {
    assert.equal(body.parameters.max_tokens, 80);
    assert.equal(body.parameters.enable_thinking, false);
    assert.equal(headers["x-dashscope-sse"], "enable");
  } else {
    assert.equal(body.stream, true);
    assert.equal(body.stream_options.include_usage, true);
    assert.equal(provider === "ark" ? body.max_completion_tokens : body.max_tokens, 80);
  }
}

async function writeStreamReply({ req, res, b, i, state, data, bailian }) {
  if (b.cancel) {
    b.target = req.socket;
    req.socket.once("close", () => b.closed.resolve());
    if (b.mode === "headers") {
      b.ready.resolve();
      return;
    }
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const split = bailian ? 1 : 2;
  const hold = b.cancel || b.hold;
  for (const frame of hold ? data.slice(0, split) : data) {
    if (!res.write(frame)) await once(res, "drain");
  }
  if (!hold) {
    res.end();
    return;
  }
  if (b.cancel) {
    b.ready.resolve();
    return;
  }
  b.held.push({ id: b.ids[i], finish: () => res.end(data.slice(split).join("")) });
  if (b.held.length === 32) {
    assert.equal(state.active, 32);
    assert.equal(new Set(b.held.map((h) => h.id)).size, 32);
    b.ready.resolve();
    if (i === 32) {
      assert(b.released && b.finished === 1);
      b.extra.resolve();
    }
  }
}

async function upstream({ build, provider, model }) {
  const fixture = await loadFixture(build, provider);
  const bailian = provider === "bailian";
  const models = bailian ? fixture.fixtureModels() : fixture.MODELS_BODY;
  const sockets = new Map();
  let state, batch;
  const server = createServer((req, res) => {
    handle(req, res).catch(() => process.exit(2));
  });
  server.keepAliveTimeout = 120000;
  server.on("clientError", (error, socket) => {
    if (error.code !== "ECONNRESET" || batch?.target !== socket) process.exit(2);
    socket.destroy();
  });
  server.on("connection", (socket) => {
    const current = state;
    assert(current);
    sockets.set(socket, ++current.connections);
    socket.once("close", () => {
      sockets.delete(socket);
      current.closed++;
      if (!sockets.size) current.drained?.();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = `127.0.0.1:${server.address().port}`;

  async function handle(req, res) {
    const b = batch;
    const i = b.ids.length;
    const kind = b.order[i];
    assert(kind !== undefined);
    b.ids.push(sockets.get(req.socket));
    state.received++;
    b.peak = Math.max(b.peak, ++state.active);
    res.once("close", () => {
      state.active--;
      if (res.writableFinished) {
        state.finished++;
        b.finished++;
      } else {
        assert(b.cancel);
        state.premature++;
        b.premature++;
      }
      if (b.ids.length === b.order.length && !state.active) b.complete.resolve();
    });
    assert.equal(req.httpVersion, "1.1");
    assert.equal(req.headers.host, host);
    assert.equal(req.headers.authorization, `Bearer ${key(provider)}`);
    const post = kind === "one" || kind === "two";
    assert.equal(req.method, post ? "POST" : "GET");
    assert.equal(req.url, paths(provider)[kind]);
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      assert(raw.length <= 8192);
    }
    const body = raw ? JSON.parse(raw) : undefined;
    if (post) checkPostBody(provider, model, kind, raw, body, req.headers);
    else assert.equal(raw, "");
    const reply = state.route({ body, path: req.url, headers: req.headers });
    assert.equal(reply.status, 200);
    if (!post) {
      checkListing(provider, kind, reply.json, models);
      const data = JSON.stringify(reply.json);
      b.hashes.push(sha(data));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(data);
      return;
    }
    await writeStreamReply({ req, res, b, i, state, data: frames(provider, reply.sse), bailian });
  }
  return {
    origin: `http://${host}`,
    async rpc(action, args) {
      switch (action) {
        case "reset": {
          assert(!state && !batch && !sockets.size);
          state = {
            route: fixture[`${provider}Routes`](),
            connections: 0,
            closed: 0,
            received: 0,
            finished: 0,
            premature: 0,
            active: 0,
          };
          return true;
        }
        case "plan": {
          assert(state && !batch && !state.active);
          const { mode, order } = args;
          batch = {
            mode,
            order,
            ids: [],
            hashes: [],
            peak: 0,
            premature: 0,
            finished: 0,
            held: [],
            hold: ["establish", "pressure", "waiter"].includes(mode),
            cancel: ["headers", "partial", "early"].includes(mode),
            ready: Promise.withResolvers(),
            closed: Promise.withResolvers(),
            extra: Promise.withResolvers(),
            complete: Promise.withResolvers(),
          };
          return true;
        }
        case "ready":
          await batch.ready.promise;
          assert.equal(state.active, batch.cancel ? 1 : 32);
          return batch.ids;
        case "closed":
          await batch.closed.promise;
          return true;
        case "release":
          assert.equal(batch.held.length, 32);
          assert.equal(state.active, 32);
          if (batch.mode === "pressure") {
            batch.released = true;
            batch.held.shift().finish();
            await batch.extra.promise;
          }
          for (const { finish } of batch.held.splice(0)) finish();
          return true;
        case "take": {
          const b = batch;
          if (b.order.length) await b.complete.promise;
          assert.equal(state.active, 0);
          assert.equal(b.finished + b.premature, b.order.length);
          assert.equal(b.premature, Number(b.cancel));
          batch = undefined;
          return { ids: b.ids, hashes: b.hashes, peak: b.peak };
        }
        case "drain": {
          assert(!batch);
          if (sockets.size)
            await new Promise((resolve) => {
              state.drained = resolve;
            });
          const { connections, closed, received, finished, premature, active } = state;
          state = undefined;
          return { connections, closed, received, finished, premature, active };
        }
        case "stop":
          assert(!state && !sockets.size);
          server.close();
          await once(server, "close");
          return true;
        default:
          assert.fail();
      }
    },
  };
}
if (import.meta.main) serve(upstream);
