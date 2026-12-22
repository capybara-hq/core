import { rejects } from "node:assert/strict";
import { createExtensionNet } from "../../src/ctx/net.js";
import { createDb } from "../../src/db/pool.js";
import { CleanupOwners } from "../../src/extensions/isolated/cleanup-guard.js";
import { MultipartOwner } from "../../src/extensions/isolated/multipart-owner.js";
import { PluginInstallLock } from "../../src/extensions/locks.js";
import {
  CleanupFenceError,
  StorageCleanupPolicy,
} from "../../src/extensions/storage-cleanup-policy.js";
import { listenForStorageFences } from "../../src/extensions/storage-cleanup-watch.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles } from "./database.js";

type Input = {
  url: string;
  incarnation: string;
  point: "before" | "after" | "restart";
  prior?: { operation: string; incarnation: string };
  port: number;
  ca: string;
  key: string;
  config: ConstructorParameters<typeof MultipartOwner>[4] & { endpoint: string };
};

// Exit deliberately from inside the claim boundary without running any finally
// blocks. A real client connection, a private TLS socket and the attempt die apart.
async function run({ url, incarnation, point, prior, port, ca, key, config }: Input) {
  const pool = createDb(url, 3);
  const { db, txHost, xactLock } = databaseHandles(pool, createLogger("error"));
  const store = new StorageCleanupPolicy(db, txHost, new PluginInstallLock(xactLock, txHost));
  const p = await store.current();
  if (!p?.alias) throw Error("Missing private policy");
  const alias = p.alias;
  const signal = new AbortController().signal;
  const owners = new CleanupOwners(
    signal,
    () => {},
    () => 1,
    () =>
      listenForStorageFences({ get: () => ({ db: { url } }), onChange: () => () => {} } as never),
  );
  const attempt = await store.reserve({ ...p, incarnation }, 60000);
  if (point === "restart") {
    await attempt.check();
    await attempt.finish();
    if (prior) {
      // Use the decorated PG verifier behind check and claim. A replacement
      // cannot adopt the old operation or impersonate its expired owner.
      for (const owner of [incarnation, prior.incarnation]) {
        const old = { ...p, incarnation: owner, operation: prior.operation };
        for (const claim of [false, true]) {
          // biome-ignore lint/complexity/useLiteralKeys: exercise the private verifier without exporting a production entry point.
          await rejects(store["verify"](old, claim), CleanupFenceError);
        }
      }
    }
    if (owners.size !== 0 || !(await owners.drain(1000))) throw Error("Unexpected recovery work");
    await pool.destroy();
    process.exit(0);
  }
  const claim = attempt.claim.bind(attempt);
  attempt.claim = async () => {
    if (point === "before") process.exit(41);
    await claim();
    process.exit(42);
  };
  const host = new URL(config.endpoint).hostname;
  const route = {
    origin: config.endpoint,
    plugins: ["object-store-s3"],
    pathPrefix: "/",
    allowLoopback: false,
    methods: ["POST", "DELETE"],
  };
  const net = createExtensionNet({
    plugin: "object-store-s3",
    isolated: true,
    reuseConnections: true,
    signal,
    config: {
      get: () => ({ net: { noProxy: [], privateEndpoints: { [alias]: route } } }) as never,
    },
    privateEndpointDeclared: (a) => a === alias,
    privateEndpointGranted: () => ({ allowed: true, signal }),
    allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
    log: { warn: () => {} },
    seams: {
      testResolution: {
        hosts: new Map(),
        ports: new Map([[`${host}:443`, { address: "127.0.0.1", port }]]),
        ca,
      },
      lookup: async () => {
        throw Error("No external resolution");
      },
    },
  });
  const owner = new MultipartOwner(
    owners,
    attempt,
    60000,
    net,
    config,
    key,
    { live: () => true, stop: () => {} },
    undefined,
  );
  await owner.create("text/plain");
  owner.cancel();
  await owners.drain(5000);
  throw Error("Claim barrier not reached");
}
process.once("message", (input: Input) => {
  void run(input).catch(() => process.exit(1));
});
