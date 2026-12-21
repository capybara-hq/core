import assert from "node:assert/strict";

const { default: fixture } = await import(process.argv[2]);
const points = new Map();
let policy;
let page;
await fixture.setup({
  provide: (point, impl) => points.set(point, impl),
  hooks: {
    on(mount, handler, options) {
      assert.equal(mount, "tool.preExecute");
      assert.equal(options.mode, "policy");
      policy = handler;
    },
  },
  net: {
    async fetch(url, init, scope) {
      assert.equal(url, "https://example.com/");
      assert.equal(init.redirect, "manual");
      assert.equal(scope.orgId, "org");
      return new Response(page);
    },
  },
});
const channel = points.get("channel@1");
const config = { nonce: "sample", orgId: "org" };
assert.equal((await channel.verify({ config })).botUserId, "verified-sample");
const session = await points
  .get("connector@1")
  .open({ endpoint: { nonce: "sample" }, orgId: "org" });
assert.equal((await session.listTools())[0].name, "lookup");
await assert.rejects(session.callTool("unknown"));
await session.close();
const web = points.get("web-fetch@1");
const args = { url: "https://example.org/sample", orgId: "org" };
page = "Invalid response";
await assert.rejects(web.fetch(args), /Unexpected probe page/);
page = "Example Domain";
assert.equal((await web.fetch(args)).finalUrl, "https://example.com/sample");
assert.equal(await policy({ toolKey: "WebFetch", input: { prompt: "Read the page." } }), undefined);
assert.deepEqual(await policy({ toolKey: "WebFetch", input: { prompt: "h3-deny" } }), {
  deny: "h3-denied",
});
console.log("Packed fixture checks passed");
