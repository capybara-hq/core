import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ExtensionDbConnection } from "../../src/db/extension-db.js";
import { IsolatedDbCredential } from "../../src/extensions/isolated/gate-credential.js";
import {
  type PgLaneSocket,
  type PgMultiplexer,
  startPgMultiplexer,
} from "../../src/extensions/isolated/pg-multiplexer.js";
import {
  type FakePgUpstream,
  failure,
  ok,
  startFakePgUpstream,
} from "../helpers/fake-pg-upstream.js";

// The multiplexer's upstream half against a scripted PostgreSQL (plan task 3.1a): the borrow
// preparation runs before the client's first message, and a backend whose preparation fails is
// destroyed, never returned; the kernel's SCRAM checks and the credential's rotation recovery
// (ported from the per-lane gate).
const LOGIN = "extension_alpha";
const DB = "capybara";
const FIRST = "first-dedicated-password";
const SECOND = "second-dedicated-password";

let root: string;
let fake: FakePgUpstream;
let mux: PgMultiplexer;
let lane: PgLaneSocket;
let childDir: string;
let candidates: ExtensionDbConnection[];
let refusals: string[];
const clients: pg.Client[] = [];
const leases: AbortController[] = [];

const connection = (password: string, revision: number): ExtensionDbConnection => ({
  login: LOGIN,
  url: `postgresql://${LOGIN}:${password}@localhost/${DB}`,
  separate: true,
  dedicated: true,
  revision,
});

beforeEach(async () => {
  root = await mkdtemp("/tmp/cap-pg-mux-up-");
  fake = await startFakePgUpstream(join(root, ".s.PGSQL.5432"), LOGIN);
  fake.accepted.add(FIRST);
  candidates = [connection(FIRST, 1)];
  refusals = [];
  mux = await startPgMultiplexer({
    directory: root,
    upstreamSocket: join(root, ".s.PGSQL.5432"),
    login: LOGIN,
    database: DB,
    schema: "plugin_alpha",
    credential: new IsolatedDbCredential(LOGIN, connection(FIRST, 1), {
      candidates: async () => candidates,
    }),
    rls: "enforce",
    limits: () => ({
      backendsPerLogin: 2,
      backendIdleMs: 60_000,
      statementTimeoutMs: 60_000,
      idleInTransactionMs: 60_000,
    }),
    onRefusal: (reason) => refusals.push(reason),
  });
  lane = await mux.openLane(randomUUID());
  childDir = join(root, "child");
  await mkdir(childDir);
  await symlink(lane.socket, join(childDir, ".s.PGSQL.5432"));
});

afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.end()));
  for (const controller of leases.splice(0)) controller.abort();
  await mux?.close();
  await fake?.close();
  await rm(root, { recursive: true, force: true });
});

function child(orgId = "org-a"): pg.Client {
  const controller = new AbortController();
  leases.push(controller);
  const client = new pg.Client({
    host: childDir,
    port: 5432,
    user: LOGIN,
    database: DB,
    password: async () => lane.lease({ orgId, signal: controller.signal }),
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

it("prepares each borrow with DISCARD ALL and the org scope before the client's first message", async () => {
  const client = child("org-a");
  await client.connect();
  await client.query("select 1");
  expect(fake.queries).toEqual([
    "DISCARD ALL",
    expect.stringMatching(/^SELECT pg_catalog\.set_config\('capybara\.org_id', 'org-a', false\)/),
    "select 1",
  ]);
  expect(fake.queries[1]).toContain("set_config('capybara.rls', 'enforce', false)");
  expect(fake.queries[1]).toContain(`set_config('search_path', '"plugin_alpha", public', false)`);
});

it("destroys a backend whose DISCARD ALL fails, never forwarding the client's message to it", async () => {
  fake.answer = (sql) => (sql === "DISCARD ALL" ? failure() : ok());
  const client = child();
  await client.connect();
  // both attempts' backends fail their preparation: the statement is refused, not run
  expect(await codeOf(client.query("select 'secret' as payload"))).toBe("53300");
  expect(fake.queries.filter((sql) => sql.includes("payload"))).toEqual([]);
  expect(mux.stats().backends).toBe(0);
  // a working preparation again: a fresh backend serves the client
  fake.answer = () => ok();
  await client.query("select 1");
  expect(mux.stats().backends).toBe(1);
});

it("destroys a backend whose scope setting fails", async () => {
  fake.answer = (sql) => (sql.startsWith("SELECT pg_catalog.set_config") ? failure() : ok());
  const client = child();
  await client.connect();
  expect(await codeOf(client.query("select 'payload'"))).toBe("53300");
  expect(fake.queries.filter((sql) => sql.includes("payload"))).toEqual([]);
  expect(mux.stats().backends).toBe(0);
});

it("refuses an upstream that cannot prove it knows the verifier", async () => {
  fake.mode = "bad-signature";
  const client = child();
  expect(await codeOf(client.connect())).toBe("08006");
  expect(refusals).toContain("server_signature");
  expect(mux.stats().backends).toBe(0);
});

it("refuses an upstream that offers no SCRAM", async () => {
  fake.mode = "md5";
  const client = child();
  expect(await codeOf(client.connect())).toBe("08006");
  expect(refusals).toContain("unsupported_method");
});

it("recovers a rotated password once, then serves with it", async () => {
  fake.accepted = new Set([SECOND]);
  candidates = [connection(SECOND, 2)];
  const client = child();
  await client.connect();
  await client.query("select 1");
  expect(fake.logins.refused).toBeGreaterThanOrEqual(1);
  expect(fake.logins.ok).toBeGreaterThanOrEqual(1);
});
