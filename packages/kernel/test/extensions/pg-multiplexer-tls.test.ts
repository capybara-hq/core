import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ExtensionDbConnection } from "../../src/db/extension-db.js";
import { IsolatedDbCredential } from "../../src/extensions/isolated/pg-credential.js";
import {
  type PgLaneSocket,
  type PgMultiplexer,
  startPgMultiplexer,
} from "../../src/extensions/isolated/pg-multiplexer.js";
import {
  CANCEL_MS,
  cancelTimeoutMs,
  connectUpstream,
  PgUpstreamAuthError,
  TCP_CANCEL_MS,
  type UpstreamTarget,
} from "../../src/extensions/isolated/pg-upstream.js";
import {
  PLAINTEXT_REFUSAL,
  resolveUpstreamTarget,
} from "../../src/extensions/isolated/pg-upstream-target.js";
import {
  FAKE_BACKEND_KEY,
  type FakePgUpstream,
  type FakeSsl,
  ok,
  startFakePgUpstream,
} from "../helpers/fake-pg-upstream.js";
import { selfSigned } from "../net/self-signed.js";

// The multiplexer's TCP + TLS upstream (plan task 3.1d) against a scripted PostgreSQL on loopback
// TCP: the SSLRequest, TLS with full verification, then the same SCRAM login, prelude and queries;
// cancel requests over TLS too; the credential's recovery through the same transport. A server that
// will not speak verified TLS is refused and reported (`upstream_tls_refused`), a network failure
// stays `upstream_failed`, and plain TCP needs the loopback exemption. A CA rotation is picked up
// from sslrootcert once a certificate fails verification after the file changed, never in a loop.
const LOGIN = "extension_alpha";
const DB = "capybara";
const FIRST = "first-dedicated-password";
const SECOND = "second-dedicated-password";

let root: string;
let fake: FakePgUpstream;
let refusals: string[];
let candidates: ExtensionDbConnection[];
const multiplexers: PgMultiplexer[] = [];
const lanes = new Map<string, PgLaneSocket>();
const clients: pg.Client[] = [];
const leases: AbortController[] = [];

const connection = (
  password: string,
  revision: number,
  host = "localhost",
): ExtensionDbConnection => ({
  login: LOGIN,
  url: `postgresql://${LOGIN}:${password}@${host}:${fake.port}/${DB}`,
  revision,
});

/** Resolves once `condition` holds, checked after each turn of the event loop (no time window). */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(async () => {
  root = await mkdtemp("/tmp/cap-pg-mux-tls-");
  fake = await startFakePgUpstream({ tcp: true }, LOGIN);
  fake.accepted.add(FIRST);
  candidates = [connection(FIRST, 1)];
  refusals = [];
});

afterEach(async () => {
  fake?.releaseCancels();
  await Promise.allSettled(clients.splice(0).map((client) => client.end()));
  for (const controller of leases.splice(0)) controller.abort();
  await Promise.all(multiplexers.splice(0).map((mux) => mux.close()));
  await fake?.close();
  await rm(root, { recursive: true, force: true });
});

const tls = (host = "localhost"): UpstreamTarget => ({
  kind: "tcp",
  host,
  port: fake.port,
  tls: { ca: fake.ca },
});

/** A multiplexer on `upstream` and one lane, with the lane's socket as a child sees it. */
async function laneOn(upstream: UpstreamTarget): Promise<{ mux: PgMultiplexer; dir: string }> {
  const mux = await startPgMultiplexer({
    directory: root,
    upstream,
    login: LOGIN,
    database: DB,
    schema: "plugin_alpha",
    credential: new IsolatedDbCredential(LOGIN, connection(FIRST, 1), {
      candidates: async () => candidates,
    }),
    rls: "enforce",
    limits: () => ({
      backendsPerLogin: 1,
      backendIdleMs: 60_000,
      statementTimeoutMs: 60_000,
      idleInTransactionMs: 60_000,
    }),
    onRefusal: (reason) => refusals.push(reason),
  });
  multiplexers.push(mux);
  const lane: PgLaneSocket = await mux.openLane(randomUUID());
  const dir = join(root, `child-${randomUUID()}`);
  await mkdir(dir);
  // the child's socket keeps the upstream's port in its name
  await symlink(lane.socketPath, join(dir, `.s.PGSQL.${upstream.port}`));
  lanes.set(dir, lane);
  return { mux, dir };
}

function child(dir: string, port: number, orgId = "org-a"): pg.Client {
  const controller = new AbortController();
  leases.push(controller);
  const lane = lanes.get(dir);
  if (!lane) throw new Error("unknown lane");
  const client = new pg.Client({
    host: dir,
    port,
    user: LOGIN,
    database: DB,
    password: async () => lane.lease({ orgId, principal: "service", signal: controller.signal }),
  });
  client.on("error", () => {});
  clients.push(client);
  return client;
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code ?? "no-code";
  }
}

it("logs in, prepares each borrow and runs queries over verified TLS", async () => {
  const { dir } = await laneOn(tls());
  const client = child(dir, fake.port, "org-a");
  await client.connect();
  await client.query("select 1");
  expect(fake.sslRequests).toBe(1);
  expect(fake.startupTransports).toEqual(["tls"]);
  expect(fake.queries).toEqual([
    "DISCARD ALL",
    expect.stringMatching(/^SELECT pg_catalog\.set_config\('capybara\.org_id', 'org-a', false\)/),
    "select 1",
  ]);
  expect(refusals).toEqual([]);
});

it("verifies an IP address host against the certificate's IP names", async () => {
  const { dir } = await laneOn(tls("127.0.0.1"));
  const client = child(dir, fake.port);
  await client.connect();
  await client.query("select 1");
  expect(fake.startupTransports).toEqual(["tls"]);
});

it("sends the kernel's cancel request over TLS, with the real backend key", async () => {
  const { dir, mux } = await laneOn(tls());
  fake.answer = (sql) => (sql === "select slow" ? undefined : ok());
  const client = child(dir, fake.port);
  await client.connect();
  const slow = client.query("select slow");
  await until(() => fake.held.length === 1);
  const { processID, secretKey } = client as unknown as { processID: number; secretKey: number };
  const request = Buffer.alloc(16);
  request.writeUInt32BE(16);
  request.writeUInt32BE(80877102, 4);
  request.writeInt32BE(processID, 8);
  request.writeInt32BE(secretKey, 12);
  const cancel = createConnection(join(dir, `.s.PGSQL.${fake.port}`));
  cancel.on("error", () => {});
  await once(cancel, "connect");
  cancel.end(request);
  await until(() => fake.cancelled.length === 1);
  expect(fake.cancelTransports).toEqual(["tls"]);
  expect(fake.cancelled[0]).toEqual(FAKE_BACKEND_KEY);
  // the cancel was confirmed (the fake closed its connection): the backend stays pooled
  fake.held[0]?.reply(ok());
  await slow;
  await client.query("select 2");
  expect(mux.stats().backends).toBe(1);
  expect(fake.logins.ok).toBe(1);
});

it("recovers a rotated password over TLS, probing through the same transport", async () => {
  const { dir } = await laneOn(tls());
  fake.accepted = new Set([SECOND]);
  candidates = [connection(SECOND, 2)];
  const client = child(dir, fake.port);
  await client.connect();
  await client.query("select 1");
  expect(fake.logins.refused).toBeGreaterThanOrEqual(1);
  expect(fake.logins.ok).toBeGreaterThanOrEqual(2);
  expect(new Set(fake.startupTransports)).toEqual(new Set(["tls"]));
});

it.each<[FakeSsl, string, string]>([
  ["refuse", "a server that answers N", "localhost"],
  ["injected", "bytes sent with the S, in its chunk", "localhost"],
  ["injected-later", "plaintext bytes in the chunk after a lone S", "localhost"],
  ["other-ca", "a certificate from another CA", "localhost"],
  ["other-host", "a certificate for another host name", "localhost"],
  ["other-host", "a certificate without the IP address among its IP names", "127.0.0.1"],
  ["tls1.1", "a server that offers TLS 1.1 at most", "localhost"],
])("refuses %s (%s, host %s) and reports it, sending no startup", async (ssl, _what, host) => {
  fake.ssl = ssl;
  const { dir, mux } = await laneOn(tls(host));
  const client = child(dir, fake.port);
  const error = await client.connect().then(
    () => undefined,
    (e: unknown) => e as Error & { code?: string },
  );
  expect(error?.code).toBe("08006");
  expect(refusals).toContain("upstream_tls_refused");
  expect(refusals).not.toContain("upstream_failed");
  expect(fake.startups).toEqual([]);
  expect(mux.stats().backends).toBe(0);
  // what reaches the child and the reasons the host logs name no secret or certificate
  const reported = [String(error?.message), ...refusals].join("\n");
  for (const secret of [FIRST, "other-host.test", "BEGIN CERTIFICATE"]) {
    expect(reported).not.toContain(secret);
  }
  // the transport's own refusal is typed and names the reason only
  const direct = await connectUpstream(tls(host), new AbortController().signal).catch(
    (e: unknown) => e,
  );
  expect(direct).toBeInstanceOf(PgUpstreamAuthError);
  expect((direct as PgUpstreamAuthError).reason).toBe("upstream_tls_refused");
  expect((direct as Error).message).not.toContain("other-host.test");
});

it("reports a network failure as upstream_failed, not a TLS refusal", async () => {
  const closed = createServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const { port } = closed.address() as { port: number };
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  const { dir } = await laneOn({ kind: "tcp", host: "127.0.0.1", port, tls: { ca: fake.ca } });
  const client = child(dir, port);
  expect(await codeOf(client.connect())).toBe("08006");
  expect(refusals).toContain("upstream_failed");
  expect(refusals).not.toContain("upstream_tls_refused");
});

it("turns Nagle off on the TCP upstream socket, under TLS and plain", async () => {
  // Node keeps the socket's setting under an internal symbol only; a TLS socket's TCP socket is
  // its parent. With Nagle on, each statement waited for a delayed ACK (~40 ms) on a remote host.
  const noDelay = (socket: object) => {
    const tcp = (socket as { _parent?: object })._parent ?? socket;
    const key = Object.getOwnPropertySymbols(tcp).find((s) => s.description === "kSetNoDelay");
    return key === undefined ? undefined : (tcp as Record<symbol, unknown>)[key];
  };
  const secure = await connectUpstream(tls(), new AbortController().signal);
  expect(noDelay(secure)).toBe(true);
  secure.destroy();
  const plain = await connectUpstream(
    { kind: "tcp", host: "127.0.0.1", port: fake.port, tls: false },
    new AbortController().signal,
  );
  expect(noDelay(plain)).toBe(true);
  plain.destroy();
});

it("connects over plain TCP to a loopback host only under net.allowInsecureLoopback", async () => {
  const url = connection(FIRST, 1).url;
  await expect(resolveUpstreamTarget({ url, allowInsecureLoopback: false })).rejects.toThrow(
    PLAINTEXT_REFUSAL,
  );
  const upstream = await resolveUpstreamTarget({ url, allowInsecureLoopback: true });
  expect(upstream).toEqual({ kind: "tcp", host: "localhost", port: fake.port, tls: false });
  const { dir } = await laneOn(upstream);
  const client = child(dir, fake.port);
  await client.connect();
  await client.query("select 1");
  expect(fake.sslRequests).toBe(0);
  expect(fake.startupTransports).toEqual(["plain"]);
});

it("resolves verify-full on the dedicated login's URL to a TLS upstream that logs in", async () => {
  const caFile = join(root, "ca.pem");
  await writeFile(caFile, fake.ca);
  const upstream = await resolveUpstreamTarget({
    url: `${connection(FIRST, 1).url}?sslmode=verify-full&sslrootcert=${encodeURIComponent(caFile)}`,
    allowInsecureLoopback: false,
  });
  expect(upstream).toMatchObject({ kind: "tcp", host: "localhost", tls: { ca: fake.ca } });
  const { dir } = await laneOn(upstream);
  const client = child(dir, fake.port);
  await client.connect();
  await client.query("select 1");
  expect(fake.startupTransports).toEqual(["tls"]);
});

it("gives a cancel request over TCP three seconds to be confirmed, one over a socket one second", () => {
  expect(cancelTimeoutMs(tls())).toBe(TCP_CANCEL_MS);
  expect(TCP_CANCEL_MS).toBe(3_000);
  expect(cancelTimeoutMs({ kind: "socket", path: "/run/.s.PGSQL.5432", port: 5432 })).toBe(
    CANCEL_MS,
  );
  expect(CANCEL_MS).toBe(1_000);
});

/** Replaces `path` as a deployment tool does: a new file renamed over the old one. */
async function replaceFile(path: string, content: string): Promise<void> {
  const next = `${path}.${randomUUID()}`;
  await writeFile(next, content);
  await rename(next, path);
}

async function verifyFullTarget(caFile: string): Promise<UpstreamTarget> {
  return resolveUpstreamTarget({
    url: `${connection(FIRST, 1).url}?sslmode=verify-full&sslrootcert=${encodeURIComponent(caFile)}`,
    allowInsecureLoopback: false,
  });
}

it.each([
  ["a bundle of the old and the new CA", () => fake.ca + fake.rotatedCa],
  ["the new CA alone", () => fake.rotatedCa],
])("logs in after a CA rotation once sslrootcert holds %s", async (_what, content) => {
  const caFile = join(root, "ca.pem");
  await writeFile(caFile, fake.ca);
  const upstream = await verifyFullTarget(caFile);
  // the server now presents a certificate from the new CA, and the file was replaced
  fake.ssl = "rotated";
  await replaceFile(caFile, content());
  const { dir } = await laneOn(upstream);
  const client = child(dir, fake.port);
  await client.connect();
  await client.query("select 1");
  expect(fake.startupTransports).toEqual(["tls"]);
  expect(refusals).toEqual([]);
  // one refused handshake, one with the new bundle; later logins start with the new bundle
  expect(fake.sslRequests).toBe(2);
  expect(upstream).toMatchObject({ tls: { ca: content() } });
  const later = await connectUpstream(upstream, new AbortController().signal);
  later.destroy();
  expect(fake.sslRequests).toBe(3);
});

it("fails closed on a CA rotation when sslrootcert did not change, cannot be read, or does not verify either, trying once", async () => {
  const caFile = join(root, "ca.pem");
  await writeFile(caFile, fake.ca);
  const upstream = await verifyFullTarget(caFile);
  fake.ssl = "rotated";
  const attempt = async () => {
    const before = fake.sslRequests;
    const error = await connectUpstream(upstream, new AbortController().signal).then(
      (socket) => {
        socket.destroy();
        return undefined;
      },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(PgUpstreamAuthError);
    expect((error as PgUpstreamAuthError).reason).toBe("upstream_tls_refused");
    return fake.sslRequests - before;
  };
  // the file is as it was read: no retry
  expect(await attempt()).toBe(1);
  // the file is gone: nothing to re-read, the old bundle stays
  await unlink(caFile);
  expect(await attempt()).toBe(1);
  expect(upstream).toMatchObject({ tls: { ca: fake.ca } });
  // a new file without the server's CA: read once, tried once more, refused
  const unrelated = selfSigned(["localhost"], ["127.0.0.1"]).cert;
  await writeFile(caFile, unrelated);
  expect(await attempt()).toBe(2);
  // the same file again: not re-read, not retried
  expect(await attempt()).toBe(1);
  expect(fake.startups).toEqual([]);
});
