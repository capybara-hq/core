import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { type IncomingHttpHeaders, request } from "node:http";
import { createServer, request as tlsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { createDb, kernelDb } from "@capybara-hq/kernel";
import type { ObjectHead, PresignedUpload, ToolResult } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { selfSigned } from "../../kernel/test/net/self-signed.js";
import { startTestS3, type TestS3 } from "../src/containers.js";
import { fakeExtensionDir } from "../src/fixtures.js";
import {
  type HeldCall,
  type IsolatedDualReplica,
  type IsolatedReplica,
  type IsolationStack,
  type ObjectCommand,
  type ObjectScope,
  packPluginArchive,
  startIsolatedDualReplica,
  startIsolationStack,
} from "../src/isolation/index.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import { createLocalAccount, waitFor } from "../src/kernel-helpers.js";

// Plan task 3 of the object store isolation switch (#1519, P5.2): two isolated replicas share
// PostgreSQL, Redis and SeaweedFS, and the required store is the brokered isolated fixture,
// installed from the offline bootstrap pin as in production. Every call goes through the kernel's
// StorageService on a replica, so the kernel adds the key prefix, and the host signs and sends the
// S3 request through ctx.net. The net seam maps the store's reviewed origin to a TLS listener in
// this file that forwards to SeaweedFS and holds one key's download open. Isolation profile only,
// like isolation-storage.container.test.ts. The `objects` op scopes (kernel, plugin, deployment) are
// the kernel-side view: StorageService called in the replica with an org id the test names. The
// consumer (fake-storage-user) is driven through its isolated lane with `callTool`, so its
// ctx.storage calls cross the boundary and the broker binds them to the invocation's org.

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const skip = docker ?? (probe.ok ? null : probe.reason);
const required = process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";

describe.runIf(required && skip !== null)("the isolation profile is required", () => {
  it("is configured", () => {
    throw new Error(`CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1 but: ${skip}`);
  });
});

const store = "isolation-object-store";
const consumer = "fake-storage-user";
const host = "storage.isolation.test";
/** The download of this key stops after its first bytes until the listener closes. */
const HELD_KEY = "revoke/held.bin";
const HELD_AFTER_BYTES = 32 * 1024;
/** The 5 s revocation bound: a revoked grant refuses new calls within it after the commit. */
const REVOCATION_BOUND_MS = 5_000;

type Gateway = Awaited<ReturnType<typeof gateway>>;

/**
 * A TLS listener for the store's reviewed origin that forwards each signed request unchanged
 * (Host, path, headers) to SeaweedFS. A GET of {@link HELD_KEY} sends its headers and first bytes,
 * then holds the rest, so a download stays in flight for as long as the test needs. `held` counts
 * the held downloads, `released` those whose connection the requesting host closed.
 */
async function gateway(s3: TestS3) {
  const { cert, key } = selfSigned([host], ["127.0.0.1"]);
  const counts = { held: 0, released: 0 };
  const server = createServer({ cert, key }, (req, res) => {
    const path = req.url ?? "/";
    const url = new URL(path, s3.endpoint);
    const hold = req.method === "GET" && url.pathname.endsWith(`/${HELD_KEY}`);
    const upstream = request(
      s3.endpoint,
      { method: req.method, path, headers: req.headers },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        if (!hold || response.statusCode !== 200) {
          response.pipe(res);
          return;
        }
        counts.held++;
        res.once("close", () => {
          counts.released++;
          response.destroy();
        });
        let sent = 0;
        response.on("data", (chunk: Buffer) => {
          if (sent >= HELD_AFTER_BYTES) {
            response.pause();
            return;
          }
          sent += chunk.length;
          res.write(chunk);
        });
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    ca: cert,
    net: { hosts: { [`${host}:443`]: { address: "127.0.0.1", port } }, ca: cert },
    counts,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** What a browser gets from a presigned URL: the request goes to the listener as `host`. */
function browser(
  gw: Gateway,
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: Buffer },
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  const target = new URL(url);
  if (target.host !== host || target.protocol !== "https:") {
    throw new Error(`presigned URL outside the reviewed origin: ${target.origin}`);
  }
  return new Promise((resolve, reject) => {
    const req = tlsRequest(
      {
        host: "127.0.0.1",
        port: gw.port,
        servername: host,
        ca: gw.ca,
        method: init.method,
        path: `${target.pathname}${target.search}`,
        headers: { host, ...init.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("error", reject);
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.once("error", reject);
    req.end(init.body);
  });
}

/** Uploads `bytes` through a presigned POST form, as a browser would. */
async function upload(gw: Gateway, signed: PresignedUpload, bytes: Buffer, contentType: string) {
  expect(signed.method).toBe("POST");
  const form = new FormData();
  for (const [name, value] of Object.entries(signed.fields ?? {})) form.append(name, value);
  form.append("file", new Blob([new Uint8Array(bytes)], { type: contentType }), "upload.bin");
  const encoded = new Request("https://form.invalid/", { method: "POST", body: form });
  return browser(gw, signed.url, {
    method: "POST",
    headers: { ...signed.headers, "content-type": encoded.headers.get("content-type") ?? "" },
    body: Buffer.from(await encoded.arrayBuffer()),
  });
}

interface Written {
  head: ObjectHead;
  sha256: string;
}
interface Read {
  head: ObjectHead;
  length: number;
  sha256: string;
  text?: string;
}
interface Page {
  items: ObjectHead[];
  cursor?: string;
}

/** Typed wrappers over {@link IsolatedReplica.objects}. */
const objects = (replica: IsolatedReplica) => ({
  put: (scope: ObjectScope, key: string, body: { text: string } | { pattern: number }) =>
    replica.objects({
      op: "put",
      scope,
      key,
      contentType: "text" in body ? "text/plain" : "application/octet-stream",
      ...body,
    }) as Promise<Written>,
  get: (scope: ObjectScope, key: string, range?: { start: number; end?: number }) =>
    replica.objects({
      op: "get",
      scope,
      key,
      ...(range && { range }),
    }) as Promise<Read | null>,
  head: (scope: ObjectScope, key: string) =>
    replica.objects({ op: "head", scope, key }) as Promise<ObjectHead | null>,
  delete: (scope: ObjectScope, key: string) => replica.objects({ op: "delete", scope, key }),
  list: (scope: ObjectScope, prefix: string, limit?: number, cursor?: string) =>
    replica.objects({
      op: "list",
      scope,
      prefix,
      ...(limit !== undefined && { limit }),
      ...(cursor !== undefined && { cursor }),
    }) as Promise<Page>,
  presignGet: (scope: ObjectScope, key: string) =>
    replica.objects({
      op: "presignGet",
      scope,
      key,
      options: { ttlSeconds: 300 },
    }) as Promise<string>,
  presignPut: (scope: ObjectScope, key: string, maxSize: number) =>
    replica.objects({
      op: "presignPut",
      scope,
      key,
      options: { contentType: "text/plain", maxSize, ttlSeconds: 300 },
    }) as Promise<PresignedUpload>,
  run: (command: ObjectCommand) => replica.objects(command),
  held: (hold: string) => replica.objects({ op: "hold", hold }) as Promise<HeldCall>,
});

/** Every key in the bucket under `prefix`, read straight from SeaweedFS (no kernel, no prefix). */
async function bucketKeys(s3: TestS3, prefix: string): Promise<string[]> {
  const client = new S3Client({
    endpoint: s3.endpoint,
    region: s3.region,
    forcePathStyle: true,
    credentials: { accessKeyId: s3.accessKey, secretAccessKey: s3.secretKey },
  });
  try {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await client.send(
        new ListObjectsV2Command({ Bucket: s3.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const item of page.Contents ?? []) if (item.Key) keys.push(item.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return keys.sort();
  } finally {
    client.destroy();
  }
}

/** All pages of `prefix` on `replicas` in turn (page n on replicas[n % length], the cursor passed on). */
async function pages(replicas: IsolatedReplica[], scope: ObjectScope, prefix: string) {
  const out: string[][] = [];
  let cursor: string | undefined;
  do {
    const replica = replicas[out.length % replicas.length] as IsolatedReplica;
    const page = await objects(replica).list(scope, prefix, 2, cursor);
    out.push(page.items.map((item) => item.key));
    cursor = page.cursor;
  } while (cursor !== undefined && out.length < 10);
  return out;
}

/**
 * How a call on the revoked required store is refused. Which layer sees the revocation first is a
 * race: the kernel once the store is unloaded (`storage.unavailable`), the isolated RPC gate while
 * the lane is being fenced, or the grant check while the revision is still registered. Each is the
 * revocation itself, never a lane crash, a gateway error or a timeout.
 */
const REVOKED_STORE_REFUSAL =
  /^(storage\.unavailable\b|Isolated RPC call refused$|extension isolation-object-store: provides:object-store@1 is not served by this revision's grant$)/;

/**
 * Polls `replica` with a storage call until one is refused, and resolves with the time since
 * `since` and the refusal; rejects when calls still succeed past `withinMs`.
 */
function refusedWithin(
  replica: IsolatedReplica,
  scope: ObjectScope,
  since: number,
  withinMs: number,
) {
  return waitFor(
    async () => {
      const error = await objects(replica)
        .head(scope, HELD_KEY)
        .then(
          () => null,
          (e: unknown) => (e instanceof Error ? e.message : String(e)),
        );
      return error === null ? null : { elapsed: performance.now() - since, error };
    },
    withinMs,
    `replica ${replica.index} to refuse storage after the revocation`,
    100,
  );
}

const dirs: string[] = [];
let stack: IsolationStack | undefined;
let s3: TestS3 | undefined;
let gw: Gateway | undefined;
let dual: IsolatedDualReplica | undefined;
afterAll(async () => {
  await dual?.stop();
  gw?.close();
  await s3?.stop();
  await stack?.stop();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.skipIf(skip !== null)(
  `two isolated replicas on the required isolated store${skip ? ` (skipped: ${skip})` : ""}`,
  () => {
    beforeAll(async () => {
      if (!probe.ok) throw new Error(probe.reason);
      const work = await mkdtemp(join(tmpdir(), "storage-replicas-"));
      dirs.push(work);
      const archive = await packPluginArchive(fakeExtensionDir(consumer), work);
      stack = await startIsolationStack({
        engineSocket: probe.profile.engineSocket,
        stateDir: probe.profile.stateDirectory,
        image: probe.profile.image,
      });
      s3 = await startTestS3();
      gw = await gateway(s3);
      // Only the consumer is config-declared: the store is the required offline bootstrap pin.
      dual = await startIsolatedDualReplica({
        stack,
        extensions: [archive.file],
        net: gw.net,
        storage: {
          isolated: true,
          s3: {
            endpoint: `https://${host}`,
            region: s3.region,
            bucket: s3.bucket,
            accessKey: s3.accessKey,
            secretKey: s3.secretKey,
          },
        },
      });
      const [a, b] = dual.replicas;
      expect(a.pid).not.toBe(b.pid);
      for (const replica of dual.replicas) {
        await replica.expectIsolated(store);
        expect(await replica.storage("installed")).toMatchObject({
          source: "install",
          ready: true,
          elected: true,
        });
      }
    });

    function started() {
      if (!dual || !gw || !s3) throw new Error("the replicas did not start");
      const [a, b] = dual.replicas;
      return { dual, gw, s3, a, b };
    }

    it("shares writes, reads, ranges, pages, presigned transfers and deletes across replicas", async () => {
      const { gw, a, b } = started();
      const scope: ObjectScope = { kind: "kernel", orgId: randomUUID() };
      const text = "replicated object bytes 0123456789";

      // A writes, B reads the same bytes
      const written = await objects(a).put(scope, "shared/one.txt", { text });
      expect(written.head).toMatchObject({ key: "shared/one.txt", size: text.length });
      expect(await objects(b).get(scope, "shared/one.txt")).toMatchObject({
        head: { key: "shared/one.txt", size: text.length },
        length: text.length,
        sha256: written.sha256,
        text,
      });
      const large = await objects(a).put(scope, "shared/large.bin", { pattern: 1024 * 1024 });
      expect(await objects(b).get(scope, "shared/large.bin")).toMatchObject({
        length: 1024 * 1024,
        sha256: large.sha256,
      });

      // ranged reads agree (the end is inclusive)
      const ranges = await Promise.all(
        [a, b].map((replica) =>
          objects(replica).get(scope, "shared/one.txt", { start: 11, end: 16 }),
        ),
      );
      for (const range of ranges) expect(range?.text).toBe(text.slice(11, 17));
      expect(ranges[0]?.sha256).toBe(ranges[1]?.sha256);

      // B presigns a GET of A's object
      const url = await objects(b).presignGet(scope, "shared/one.txt");
      const download = await browser(gw, url, { method: "GET" });
      expect(download.status, download.body.toString()).toBe(200);
      expect(download.body.toString()).toBe(text);

      // B presigns an upload that A then reads
      const uploaded = "uploaded through a form signed on B";
      const form = await upload(
        gw,
        await objects(b).presignPut(scope, "shared/uploaded.txt", 1024),
        Buffer.from(uploaded),
        "text/plain",
      );
      expect(form.status, form.body.toString()).toBeGreaterThanOrEqual(200);
      expect(form.status, form.body.toString()).toBeLessThan(300);
      expect(await objects(a).get(scope, "shared/uploaded.txt")).toMatchObject({
        head: { size: uploaded.length },
        text: uploaded,
      });

      // list pagination agrees on each replica and across them, cursors passed between replicas
      const keys = ["pages/k0", "pages/k1", "pages/k2", "pages/k3", "pages/k4"];
      for (const key of keys) await objects(a).put(scope, key, { text: key });
      const expected = [["pages/k0", "pages/k1"], ["pages/k2", "pages/k3"], ["pages/k4"]];
      expect(await pages([a], scope, "pages/")).toEqual(expected);
      expect(await pages([b], scope, "pages/")).toEqual(expected);
      expect(await pages([b, a], scope, "pages/")).toEqual(expected);

      // A deletes, B sees null
      await objects(a).delete(scope, "shared/one.txt");
      expect(await objects(b).get(scope, "shared/one.txt")).toBeNull();
      expect(await objects(b).head(scope, "shared/one.txt")).toBeNull();
      expect(await objects(b).head(scope, "shared/uploaded.txt")).toMatchObject({
        size: uploaded.length,
      });
    });

    it("prefixes keys for the calling org, keeps orgs apart and refuses template keys", async () => {
      const { s3, a, b } = started();
      const first = randomUUID();
      const second = randomUUID();
      const kernelScope: ObjectScope = { kind: "kernel", orgId: first };
      const pluginScope: ObjectScope = { kind: "plugin", plugin: consumer, orgId: first };
      const marker = `isolation-replicas/${first}.txt`;
      await objects(a).put(kernelScope, "docs/a.txt", { text: "kernel object" });
      await objects(a).put(pluginScope, "docs/p.txt", { text: "plugin object" });
      await objects(a).put({ kind: "deployment" }, marker, { text: "deployment object" });

      // the bucket holds each object only under the kernel's prefix for its scope
      expect(await bucketKeys(s3, `kernel/${first}/`)).toEqual([`kernel/${first}/docs/a.txt`]);
      expect(await bucketKeys(s3, `plugins/fake-storage-user/${first}/`)).toEqual([
        `plugins/fake-storage-user/${first}/docs/p.txt`,
      ]);
      expect(await bucketKeys(s3, `deployment/${marker}`)).toEqual([`deployment/${marker}`]);
      const everything = await bucketKeys(s3, "");
      expect(everything.filter((key) => key.includes(first))).toEqual(
        [
          `deployment/${marker}`,
          `kernel/${first}/docs/a.txt`,
          `plugins/fake-storage-user/${first}/docs/p.txt`,
        ].sort(),
      );

      // the owning org reads them on the other replica; a second org cannot
      expect(await objects(b).get(kernelScope, "docs/a.txt")).toMatchObject({
        text: "kernel object",
      });
      expect(await objects(b).get(pluginScope, "docs/p.txt")).toMatchObject({
        text: "plugin object",
      });
      for (const scope of [
        { kind: "kernel", orgId: second },
        { kind: "plugin", plugin: consumer, orgId: second },
      ] satisfies ObjectScope[]) {
        for (const replica of [a, b]) {
          expect(await objects(replica).get(scope, "docs/a.txt")).toBeNull();
          expect(await objects(replica).get(scope, "docs/p.txt")).toBeNull();
          expect(await objects(replica).head(scope, "docs/a.txt")).toBeNull();
          expect((await objects(replica).list(scope, "")).items).toEqual([]);
        }
      }
      // a scope cannot leave its prefix through a key or a list prefix, on either replica and for
      // any call: each form is refused before the store and the bucket is left as it was
      const before = await bucketKeys(s3, "");
      const escapes = [
        `../../kernel/${first}/docs/a.txt`,
        `docs/../../../kernel/${first}/docs/a.txt`,
        "../x",
        "a/../../x",
        "./x",
        "a/./b",
        "a/..",
        `/kernel/${first}/docs/a.txt`,
        "/x",
        "a\\..\\..\\x",
        "docs\\a.txt",
        "a/\u0000/x",
      ];
      const intruders = [
        { kind: "kernel", orgId: second },
        { kind: "plugin", plugin: consumer, orgId: second },
      ] satisfies ObjectScope[];
      for (const replica of [a, b]) {
        for (const scope of intruders) {
          for (const key of escapes) {
            // one call at a time: each refusal is matched to its own call, not to reply order
            const calls: (() => Promise<unknown>)[] = [
              () => objects(replica).get(scope, key),
              () => objects(replica).head(scope, key),
              () => objects(replica).put(scope, key, { text: "escaped" }),
              () => objects(replica).list(scope, key),
              () => objects(replica).presignGet(scope, key),
              () => objects(replica).presignPut(scope, key, 16),
            ];
            for (const call of calls) await expect(call()).rejects.toThrow("invalid storage key");
          }
        }
      }
      expect(await bucketKeys(s3, "")).toEqual(before);

      // a key with a POST policy variable never reaches the store
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the S3 POST policy variable
      const variable = "${filename}";
      for (const replica of [a, b]) {
        await expect(
          objects(replica).put(kernelScope, `docs/${variable}`, { text: "x" }),
        ).rejects.toThrow("must not contain '${'");
        await expect(
          objects(replica).presignPut(kernelScope, `uploads/${variable}`, 16),
        ).rejects.toThrow("must not contain '${'");
      }
      expect((await bucketKeys(s3, "")).some((key) => key.includes("${"))).toBe(false);
    });

    it("rejects a presigned upload above its declared size at the store", async () => {
      const { gw, s3, a, b } = started();
      const org = randomUUID();
      const scope: ObjectScope = { kind: "kernel", orgId: org };
      const limit = 16;

      // the same declared size admits an upload that fits
      const fits = await upload(
        gw,
        await objects(b).presignPut(scope, "limits/fits.txt", limit),
        Buffer.alloc(limit, "a"),
        "text/plain",
      );
      expect(fits.status, fits.body.toString()).toBeGreaterThanOrEqual(200);
      expect(fits.status, fits.body.toString()).toBeLessThan(300);
      expect(await objects(a).head(scope, "limits/fits.txt")).toMatchObject({ size: limit });

      // one byte over is refused by the store for its size, not for a signature or policy fault
      const over = await upload(
        gw,
        await objects(b).presignPut(scope, "limits/over.txt", limit),
        Buffer.alloc(limit + 1, "b"),
        "text/plain",
      );
      expect(over.status, over.body.toString()).toBeGreaterThanOrEqual(400);
      expect(over.status, over.body.toString()).toBeLessThan(500);
      expect(over.body.toString()).toContain("<Code>EntityTooLarge</Code>");
      expect(await objects(a).head(scope, "limits/over.txt")).toBeNull();
      expect(await bucketKeys(s3, `kernel/${org}/limits/`)).toEqual([
        `kernel/${org}/limits/fits.txt`,
      ]);
    });

    it("an isolated plugin's ctx.storage lands under its prefix for the calling org on both replicas", async () => {
      const { dual, s3, a, b } = started();
      const owner = "storage-owner";
      const raw = createDb(dual.db.adminUrl, 1);
      let accountId: string;
      try {
        accountId = await createLocalAccount(kernelDb(raw), owner);
      } finally {
        await raw.destroy();
      }
      const first = await a.createOrg(owner, [consumer]);
      const second = await b.createOrg(owner, [consumer]);
      const conversationId = randomUUID();
      const call = (replica: IsolatedReplica, orgId: string, tool: string, input: unknown) =>
        replica.callTool({ plugin: consumer, tool, input, orgId, accountId, conversationId });
      const says = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
      const note = "kept for org one";

      // the child writes on A and reads on B, in the calling org, through its isolated lane
      expect(await call(b, first, "read_note", {})).toEqual(says("There is no note yet."));
      expect(await call(a, first, "note", { text: note })).toEqual(
        says(`Stored the note (${note.length} bytes).`),
      );
      expect(await call(b, first, "read_note", {})).toEqual(says(note));

      // the bucket holds the note only under the plugin's prefix for that org
      const key = `plugins/fake-storage-user/${first}/notes/${conversationId}.txt`;
      expect(await bucketKeys(s3, `plugins/fake-storage-user/`)).toContain(key);
      expect((await bucketKeys(s3, "")).filter((k) => k.includes(conversationId))).toEqual([key]);

      // the same conversation in a second org sees no note on either replica, and writes none
      for (const replica of [a, b]) {
        expect(await call(replica, second, "read_note", {})).toEqual(says("There is no note yet."));
      }
      expect(await bucketKeys(s3, `plugins/fake-storage-user/${second}/`)).toEqual([]);
      expect(await call(b, first, "read_note", {})).toEqual(says(note));
    });

    // Runs last: it revokes the store's grant for the rest of the file.
    it("aborts in-flight calls on a grant revocation and refuses storage on both replicas", async () => {
      const { dual, gw, s3, a, b } = started();
      const org = randomUUID();
      const scope: ObjectScope = { kind: "kernel", orgId: org };
      const held = await objects(a).put(scope, HELD_KEY, { pattern: 256 * 1024 });
      expect(held.head.size).toBe(256 * 1024);

      // only the grant epoch can reach replica B: its revocation hints are swallowed
      await b.dropHints();
      // B's download is in flight: the listener holds the rest of the body
      expect(
        await objects(b).run({ op: "holdGet", scope, key: HELD_KEY, hold: "read" }),
      ).toMatchObject({ head: { size: 256 * 1024 } });
      expect(gw.counts).toEqual({ held: 1, released: 0 });
      // A's upload is in flight: its body waits for more bytes
      await objects(a).run({
        op: "holdPut",
        scope,
        key: "revoke/partial.bin",
        contentType: "application/octet-stream",
        hold: "write",
      });
      expect(await objects(b).held("read")).toEqual({ state: "pending" });
      expect(await objects(a).held("write")).toEqual({ state: "pending" });

      // measured from before the request: the commit happens inside it
      const sent = performance.now();
      await a.revokeGrant(store, { reason: "revoke the required store mid-operation" });

      // the next call is refused on both replicas within the revocation bound, as the revoked
      // required store (not a lane crash, a gateway error or a timeout)
      const refusals = await Promise.all(
        dual.replicas.map((replica) => refusedWithin(replica, scope, sent, REVOCATION_BOUND_MS)),
      );
      for (const refusal of refusals) {
        expect(refusal.elapsed).toBeLessThanOrEqual(REVOCATION_BOUND_MS);
        expect(refusal.error).toMatch(REVOKED_STORE_REFUSAL);
      }

      // both in-flight calls were aborted by the revocation, within its bound, not completed
      const aborted = await Promise.all(
        [
          { replica: a, hold: "write" },
          { replica: b, hold: "read" },
        ].map(({ replica, hold }) =>
          waitFor(
            async () => {
              const call = await objects(replica).held(hold);
              return call.state === "pending" ? null : { call, at: performance.now() - sent };
            },
            15_000,
            `the held ${hold} to end`,
          ),
        ),
      );
      for (const { call, at } of aborted) {
        expect(call).toMatchObject({
          state: "failed",
          error: expect.stringMatching(/^Isolated RPC (call refused|handler failed)$/),
        });
        expect(at).toBeLessThanOrEqual(REVOCATION_BOUND_MS);
      }
      // the host closed B's held download itself: the brokered transport request was killed, not
      // only the caller's read
      await waitFor(
        async () => gw.counts.released === 1,
        15_000,
        "the host to close the held download on replica B",
      );
      expect(gw.counts).toEqual({ held: 1, released: 1 });

      // each replica stops serving storage: its readiness reports the storage check failing
      for (const replica of dual.replicas) {
        await waitFor(
          async () => {
            const response = await replica.request("/readyz");
            const body = (await response.json()) as Record<string, unknown>;
            return response.status === 503 && body.storage === "error";
          },
          15_000,
          `replica ${replica.index} to report storage failing`,
        );
        await expect(objects(replica).get(scope, HELD_KEY)).rejects.toThrow();
      }

      // what stopped B was the grant epoch: the revocation hint reached it and was swallowed
      const dropped = await waitFor(
        async () => {
          const calls = await b.droppedHints();
          return calls.includes("fenceRevocation") ? calls : null;
        },
        15_000,
        "the swallowed grant revocation hint on replica B",
      );
      expect(dropped).toContain("fenceRevocation");
      // the aborted upload left no object
      expect(await bucketKeys(s3, `kernel/${org}/revoke/`)).toEqual([`kernel/${org}/${HELD_KEY}`]);
      console.info(
        "Revoked isolated store",
        JSON.stringify({
          refusedMs: refusals.map((r) => Math.round(r.elapsed)),
          refusals: refusals.map((r) => r.error),
          abortedMs: aborted.map((r) => Math.round(r.at)),
          aborted: aborted.map((r) => r.call),
        }),
      );
    });
  },
);
