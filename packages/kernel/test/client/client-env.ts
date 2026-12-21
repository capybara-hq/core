import { createHash } from "node:crypto";
import { request } from "node:http";
import { expect } from "vitest";
import { ExtensionHost } from "../../src/extensions/host.js";
import {
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { importPlugin, type OrgEnv } from "../catalog/org-env.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { enableExtensions, PW, type Req, waitFor } from "../helpers/runs.js";

/**
 * Shared setup of the client delivery and shell tests (client extensions spec §9): plugin packages
 * with client code built in the test (any slots, a stylesheet, an svg asset), sessions whose cookie
 * a raw HTTP request can carry, and a raw GET that sends the path byte for byte (no URL
 * normalisation: `..`, `%2F` and backslashes reach the kernel as written).
 */

const enc = (s: string) => new TextEncoder().encode(s);

export const sha384 = (data: Uint8Array) =>
  `sha384-${createHash("sha384").update(data).digest("base64")}`;

export const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** One component of a test plugin. */
export interface TestComponent {
  id: string;
  slot: string;
}

/** A plugin with client code: a component per entry of `components`, plus a stylesheet and an svg. */
export async function clientPlugin(o: {
  name: string;
  version?: string;
  components: TestComponent[];
  /** Adds `styles/a.css` (which uses the svg) and `assets/logo.svg`. */
  decorated?: boolean;
  namedIcon?: boolean;
  inlinePurposes?: boolean;
  /** The extension's setup throws (its load fails after approval). */
  setupThrows?: boolean;
  /** Registers a `ctx.ui.query` handler (answers `{ ok: true }`) for this component id. */
  query?: string;
}): Promise<Uint8Array> {
  const version = o.version ?? "1.0.0";
  const files: Record<string, Uint8Array> = {};
  if (o.namedIcon) files["brand.svg"] = enc('<svg xmlns="http://www.w3.org/2000/svg"/>');
  const integrity: Record<string, string> = {};
  const add = (path: string, data: Uint8Array) => {
    files[`dist/client/${path}`] = data;
    integrity[`./dist/client/${path}`] = sha384(data);
  };
  add("client.mjs", enc(`export default { name: ${JSON.stringify(o.name)}, v: "${version}" };\n`));
  const styles: string[] = [];
  const assets: string[] = [];
  if (o.decorated) {
    add("assets/logo.svg", enc('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'));
    add(
      "styles/a.css",
      enc(
        '@layer extensions {\n[data-cap-part~="shell"] { background: url(../assets/logo.svg); }\n}\n',
      ),
    );
    styles.push("./dist/client/styles/a.css");
    assets.push("./dist/client/assets/logo.svg");
  }
  const ui = o.components.map((c) => ({
    id: c.id,
    title: { zh: c.id, en: c.id },
    slot: c.slot,
    kind: "component",
  }));
  const ids = o.components.map((c) => c.id);
  const purpose = { en: "Render test components", zh: "渲染测试组件" };
  const [first, ...rest] = ids;
  const permissions =
    o.inlinePurposes && first !== undefined
      ? {
          client: { purpose },
          ui: {
            components: [
              { value: first, purpose },
              ...(rest.length > 0 ? [{ covers: rest, purpose }] : []),
            ],
          },
        }
      : { client: true, ui: { components: ids } };
  const base = { name: o.name, version, sdk: "^0.1.0-rc.0", provides: [], permissions, ui };
  return pluginTgz({
    manifest: { name: o.name, version, ...(o.namedIcon && { icons: { brand: "./brand.svg" } }) },
    files,
    extension: {
      manifest: { permissions, ui },
      section: {
        client: {
          entry: "./dist/client/client.mjs",
          realm: "inPage",
          ...(styles.length > 0 && { styles }),
          ...(assets.length > 0 && { assets }),
          integrity,
          apiVersion: 1,
        },
      },
      entry: [
        'import { defineExtension } from "@capybara-hq/plugin-sdk";',
        `export default defineExtension({ ...${JSON.stringify(base)}, setup(ctx) { ${
          o.setupThrows ? 'throw new Error("setup failed on purpose");' : ""
        }${
          o.query !== undefined
            ? `ctx.ui.query(${JSON.stringify(o.query)}, async () => ({ ok: true }));`
            : ""
        } } });`,
      ].join("\n"),
    },
  });
}

/** Stages a client plugin through the platform import without confirming it. */
export async function stageClientPlugin(env: OrgEnv, bytes: Uint8Array): Promise<string> {
  const r = await env.root({
    method: "POST",
    url: "/api/v1/admin/catalog/import/file",
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(bytes),
  });
  expect(r.statusCode, r.body).toBe(200);
  return (r.json() as { stagingId: string }).stagingId;
}

/** Imports a client plugin as the super admin and waits until this replica runs `version`. */
export async function importClientPlugin(
  env: OrgEnv,
  bytes: Uint8Array,
  name: string,
  version = "1.0.0",
): Promise<string> {
  const itemId = await importPlugin(env, bytes);
  await waitFor(
    async () => env.k.app.get(ExtensionHost).current(name)?.version === version,
    15_000,
    `${name} ${version} loaded`,
  );
  // the replica's status row is what the access check reads
  await waitFor(
    async () =>
      (await env.db
        .selectFrom("extension_replica_status")
        .select("plugin")
        .where("plugin", "=", name)
        .where("sha256", "=", sha256(bytes))
        .where("state", "=", "loaded")
        .executeTakeFirst()) !== undefined,
    15_000,
    `${name} ${version} reported loaded`,
  );
  return itemId;
}

/** A signed-in person: the inject request function and the cookie header for raw requests. */
export interface Person {
  req: Req;
  cookie(): string;
}

export async function signIn(env: OrgEnv, login: string): Promise<Person> {
  const jar = cookieJar();
  const req = asUser(env.k.http, jar);
  const r = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(r.statusCode, r.body).toBe(200);
  return { req, cookie: () => jar.header() ?? "" };
}

/** A raw response: status, lower-case headers and body bytes. */
export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** GET (or `method`) `path` over real HTTP on the kernel's port, the path sent exactly as given. */
export function rawGet(
  env: OrgEnv,
  path: string,
  cookie?: string,
  method: "GET" | "HEAD" = "GET",
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const r = request(
      {
        host: "127.0.0.1",
        port: env.k.port,
        method,
        path,
        headers: cookie ? { cookie } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    r.on("error", reject);
    r.end();
  });
}

/** The error code of a raw response's JSON envelope. */
export const rawCode = (r: RawResponse): string | undefined => {
  try {
    return (JSON.parse(r.body.toString("utf8")) as { error?: { code?: string } }).error?.code;
  } catch {
    return undefined;
  }
};

/**
 * Waits until this replica's status row for `name` names package `sha` in `state` while serving
 * `serving` (`serving_sha256`): the old package beside a pending or failed new one.
 */
export async function waitForServing(
  env: OrgEnv,
  name: string,
  sha: string,
  state: "pending" | "failed" | "loaded",
  serving: string | null,
): Promise<void> {
  await waitFor(
    async () =>
      (await env.db
        .selectFrom("extension_replica_status")
        .select("plugin")
        .where("plugin", "=", name)
        .where("sha256", "=", sha)
        .where("state", "=", state)
        .where("serving_sha256", serving === null ? "is" : "=", serving)
        .executeTakeFirst()) !== undefined,
    15_000,
    `${name} ${state} serving ${serving}`,
  );
}

/** Writes the kill switch through the admin route (the super admin's session). */
export async function setKillSwitch(
  root: Req,
  value: { enabled?: boolean; disabled?: string[] },
): Promise<void> {
  const r = await root({
    method: "PUT",
    url: "/api/v1/admin/settings",
    payload: { clientExtensions: value },
  });
  expect(r.statusCode, r.body).toBe(200);
}

/**
 * Imports a client plugin with the `org.page` component `board` (and its `ctx.ui.query`), turns it
 * on in the env's org and waits for the grant the env's autoApprove records for its revision, with
 * browser full access (client code needs it: no isolated client realm exists). For the browser kill switch tests (plan task
 * 1.5b). Returns the build (package sha256) and the revision.
 */
export async function importGrantedClientPlugin(
  env: OrgEnv,
  name: string,
  /** An upgrade: this version of a plugin already on in the org (default 1.0.0, turned on). */
  version?: string,
): Promise<{ build: string; revision: RevisionIdentity }> {
  const bytes = await clientPlugin({
    name,
    ...(version !== undefined && { version }),
    components: [{ id: "board", slot: "org.page" }],
    query: "board",
  });
  const build = sha256(bytes);
  await importClientPlugin(env, bytes, name, version);
  if (version === undefined) await enableExtensions(env.db, env.orgId, name);
  const pkg = await env.db
    .selectFrom("extension_packages")
    .select(["version", "sha512"])
    .where("sha256", "=", build)
    .executeTakeFirstOrThrow();
  if (pkg.sha512 === null) throw new Error("The package digest is recorded at ingest");
  const revision: RevisionIdentity = { plugin: name, version: pkg.version, sha512: pkg.sha512 };
  // the env's autoApprove grants the revision (generated fixture purposes, browser full access:
  // no isolated client realm exists), as a reviewed grant would; wait until it is recorded
  const grants = env.k.app.get(ExtensionRevisionGrants);
  const grant = await waitFor(
    async () => (await grants.live(revision)) ?? false,
    30_000,
    `the autoApprove grant of ${name}@${revision.version}`,
  );
  expect(grant.keys).toContain(fullAccessKey("browser"));
  expect(grant.realms).toHaveProperty("browser");
  return { build, revision };
}
