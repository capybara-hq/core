import assert from "node:assert/strict";
import { readSync, writeSync } from "node:fs";
import { createRequire } from "node:module";

assert.deepEqual(Object.keys(process.env), []);
assert.equal(process.version, "v24.22.1");
createRequire(import.meta.url)("./guard.node");
const { default: p } = await import("./provider/dist/index.mjs");
let store;
assert.equal(p.name, "object-store-s3");
assert.equal(p.version, "0.1.0-rc.18");
await p.setup({
  config: { bucket: "probe" },
  provide(point, x) {
    assert.equal(point, "object-store@1");
    store = x;
  },
});
assert.equal(store.transport, "s3");
assert.equal(await store.uri("deployment/test"), "s3://probe/deployment/test");
const key = "deployment/test",
  options = { contentType: "text/plain", maxSize: 4, ttlSeconds: 60 };
const signal = new AbortController().signal;
for (const method of ["head", "delete", "list", "get", "put", "presignGet", "presignPut"]) {
  const result = await store.execute(
    method === "list"
      ? { method, prefix: "deployment/", limit: 1 }
      : method === "put"
        ? { method, key, contentType: "text/plain", size: 4 }
        : method === "presignPut"
          ? { method, key, options }
          : method === "presignGet"
            ? { method, key, options: { ttlSeconds: 60 } }
            : { method, key },
    async (action) => {
      assert.equal(action, method);
      return { done: true, instruction: "terminal" };
    },
    signal,
  );
  assert.equal(result, "terminal");
}
for (const [method, sequence] of [
  ["put", ["beginMultipart", "uploadPart", "uploadPart", "completeMultipart"]],
  ["deletePrefix", ["listForDeletion", "deletePage", "listForDeletion"]],
]) {
  const result = await store.execute(
    method === "put"
      ? { method, key, contentType: "text/plain" }
      : { method, prefix: "deployment/" },
    async (action) => {
      assert.equal(action, sequence.shift());
      return sequence.length
        ? { done: false, count: sequence.length === 1 ? 0 : 1 }
        : { done: true, instruction: "terminal" };
    },
    signal,
  );
  assert.equal(result, "terminal");
}
writeSync(1, "OK\n");
if (process.argv[2] === "output") {
  assert.equal(readSync(0, Buffer.alloc(1)), 1);
  writeSync(1, "unexpected\n");
}
setInterval(() => {}, 5000);
