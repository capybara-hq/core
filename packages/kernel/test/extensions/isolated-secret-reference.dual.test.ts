import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secretReferenceKey } from "@capybara-hq/plugin-sdk";
import { Agent, buildConnector } from "undici";
import { expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createExtensionNet } from "../../src/ctx/net.js";
import { createScopedSecrets } from "../../src/ctx/secrets.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import { selfSigned } from "../net/self-signed.js";

const plugin = "secret-fixture";
const credential = "fixture-private-bearer";
const { cert, key } = selfSigned(["vendor.test", "other.test"], []);
const childSource = `
  import { createChildSession } from "./packages/kernel/src/extensions/isolated/child-session.ts";
  import { IsolatedRpcPeer } from "./packages/kernel/src/extensions/isolated/rpc.ts";
  const session = createChildSession(
    process.argv[1],
    (method, payload, options) => rpc.call(method, payload, options),
    { postgresDir: "/gate" },
  );
  const rpc = new IsolatedRpcPeer(process.stdin, process.stdout, {
    handle: session.handle,
    onClose: () => { void session.close(); },
  });
`;
const pluginSource = `
  export default {
    name: "${plugin}", version: "1.0.0", sdk: "*", provides: [],
    permissions: { tools: ["vendor"] },
    setup(ctx) {
      const secrets = ctx.secrets;
      ctx.tools.register({ name: "vendor", description: "Use the reviewed vendor.", inputSchema: {} },
        async ({ origin, url, reference, issueOnly }) => {
          const handle = reference ?? await secrets.reference("token", { origin, use: "bearer" });
          if (issueOnly) return handle;
          const response = await ctx.net.fetch(url, { redirect: "manual" }, { secretRef: handle });
          return { handle, status: response.status, headers: [...response.headers], body: await response.text() };
        });
    },
  };
`;

/** Launch the production child session and RPC peer in a separate process over test-owned pipes. */
async function child(root: string, orgId: string, broker: ReturnType<typeof createIsolatedBroker>) {
  const worker = spawn(
    process.execPath,
    [
      "--conditions=@capybara-hq/source",
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      childSource,
      root,
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.base.json" },
    },
  );
  const exited = once(worker, "exit");
  const active = new Map<string, Invocation>();
  const rpc = new IsolatedRpcPeer(worker.stdout, worker.stdin, {
    handle(method, payload, signal) {
      const { invocation, args } = payload as { invocation: string; args: unknown[] };
      const scope = active.get(invocation);
      if (!scope) throw new Error("Missing test invocation");
      return broker(method, args, scope, signal);
    },
  });
  const close = async () => {
    rpc.close();
    worker.stdin.end();
    await exited;
  };
  try {
    await rpc.call("initialize", {
      mode: "org",
      orgId,
      nonce: "fixture-nonce",
      entry: "index.mjs",
      db: { login: "secret_fixture", url: "postgresql://secret_fixture@localhost/db?host=%2Fgate" },
    });
    await rpc.call("config.prepare", { orgId, version: "fixture-config", config: {}, retire: [] });
  } catch (error) {
    await close();
    throw error;
  }
  let number = 0;
  return {
    close,
    async invoke(input: Record<string, unknown>) {
      const invocation = String(++number);
      const lifetime = new AbortController();
      const cleanup: NonNullable<Invocation["cleanup"]> = new Set();
      active.set(invocation, { mode: "org", orgId, signal: lifetime.signal, cleanup });
      try {
        return await rpc.call("invoke", {
          invocation,
          configVersion: "fixture-config",
          callback: "tool:vendor",
          args: [input, {}],
        });
      } finally {
        lifetime.abort();
        active.delete(invocation);
        await Promise.all([...cleanup].map((dispose) => dispose()));
      }
    },
  };
}

it("keeps Bearer credentials in the host and rejects replay between invocations and replicas", async () => {
  const root = await mkdtemp(join(tmpdir(), "capybara-secret-child-"));
  const requests: { url: string | undefined; authorization: string | undefined }[] = [];
  let otherOrigin: string;
  const vendor = createServer({ cert, key }, (req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    if (req.url === "/redirect") {
      res.writeHead(302, { location: `${otherOrigin}/other` }).end();
    } else {
      res.writeHead(200, { "x-echo": credential, "x-vendor": "vendor" }).end("ok");
    }
  });
  const children: Awaited<ReturnType<typeof child>>[] = [];
  try {
    await writeFile(join(root, "index.mjs"), pluginSource);
    vendor.listen(0, "127.0.0.1");
    await once(vendor, "listening");
    const { port } = vendor.address() as AddressInfo;
    const origin = `https://vendor.test:${port}`;
    otherOrigin = `https://other.test:${port}`;
    const connect = buildConnector({ ca: cert });
    const config = KernelConfigSchema.parse({
      db: { url: "postgresql://fixture@localhost/db" },
      redis: { url: "redis://localhost" },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
    });
    const net = createExtensionNet({
      config: { get: () => config },
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      log: { warn() {} },
      plugin,
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      signal: new AbortController().signal,
      seams: {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        dispatcherFor: () =>
          new Agent({ connect: (opts, cb) => connect({ ...opts, hostname: "127.0.0.1" }, cb) }),
      },
    });
    const store = {
      get: async () => credential,
      async set() {
        throw new Error("Unexpected write");
      },
    };
    // Each host has its own broker and live-invocation map for the same revision and durable store.
    const replica = () =>
      createIsolatedBroker({
        plugin,
        revision: "fixture-sha256",
        ctx: {
          net,
          scopedSecrets: createScopedSecrets({
            namespace: plugin,
            store,
            keys: new Set([secretReferenceKey("token", { origin, use: "bearer" })]),
            authorize: async () => new AbortController().signal,
            refuse() {
              throw new Error("Not authorized");
            },
          }),
        } as KernelExtensionContext,
        current: () => true,
        network: async () => true,
        effects() {
          throw new Error("Unexpected effect");
        },
        keys() {
          throw new Error("Unexpected key");
        },
      });

    const first = replica();
    const owner = await child(root, "org-a", first);
    children.push(owner);
    const otherOrg = await child(root, "org-b", first);
    children.push(otherOrg);
    const sibling = await child(root, "org-a", replica());
    children.push(sibling);
    const answer = await owner.invoke({ origin, url: `${origin}/ok` });
    expect(answer).toEqual({
      handle: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
      status: 200,
      headers: expect.arrayContaining([["x-vendor", "vendor"]]),
      body: "ok",
    });
    expect(JSON.stringify(answer)).not.toContain(credential);
    expect(JSON.stringify(answer)).not.toContain("x-echo");
    const reference = await owner.invoke({ origin, issueOnly: true });
    expect(reference).toMatch(/^[A-Za-z0-9_-]{32}$/);
    for (const lane of [owner, otherOrg, sibling]) {
      await expect(lane.invoke({ url: `${origin}/replay`, reference })).rejects.toMatchObject({
        code: "refused",
      });
    }
    await expect(
      owner.invoke({ origin, url: `${otherOrigin}/wrong-origin` }),
    ).rejects.toMatchObject({
      code: "refused",
    });
    await expect(owner.invoke({ origin, url: `${origin}/redirect` })).rejects.toBeDefined();
    expect(requests).toEqual([
      { url: "/ok", authorization: `Bearer ${credential}` },
      { url: "/redirect", authorization: `Bearer ${credential}` },
    ]);
  } finally {
    await Promise.all(children.map((lane) => lane.close()));
    vendor.closeAllConnections();
    await new Promise<void>((resolve) => vendor.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
