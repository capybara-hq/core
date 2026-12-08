import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PluginImport } from "../../src/catalog/plugin-import.js";
import { readPluginPackage } from "../../src/catalog/plugin-package.js";
import { PlatformPluginUpdater } from "../../src/catalog/plugin-upgrade.js";
import { blobKey } from "../../src/extensions/blobs.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { usableSkills } from "../../src/skills/usable.js";
import { StorageService } from "../../src/storage/storage.service.js";
import { setKillSwitch } from "../client/client-env.js";
import { accountsFor } from "../helpers/identity.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { createOrg, PW, type Req, session, waitFor } from "../helpers/runs.js";
import {
  importPlugin,
  type OrgEnv,
  resetOrgCatalog,
  setDeployment,
  setScope,
  startOrgEnv,
} from "./org-env.js";
import { bundlePlugin, mcpTemplate, skillPlugin, templatePlugin } from "./packages.js";

/**
 * Plugin scope phase 3, Task 4 (spec §14, rulings P3-7, P3-8, P3-13, P3-14, P3-15'): an org admin
 * uploads a plugin tgz without an extension. It is reviewed like a platform import, then owned by
 * the org, scope `named: [owner]`, installed there by the scope sync. Staging is per org; custom
 * deny refuses by content; a name live for another owner is refused naming the owner; dependencies
 * must be usable by the org.
 */

let env: OrgEnv;
/** `env.orgId` is org A ("Acme"; boss is its admin, mem a member, guest a guest). */
let orgA: string;
/** Org B ("B"; root is its owner). */
let orgB: string;
/** Org C ("C"; root is its owner). */
let orgC: string;
let guest: Req;

beforeAll(async () => {
  env = await startOrgEnv();
  orgA = env.orgId;
  orgB = await createOrg(env.root, "B");
  orgC = await createOrg(env.root, "C");
  const guestId = (
    await accountsFor(env.db).createLocal({ login: "guest", password: PW, displayName: "G" })
  ).id;
  await env.db
    .insertInto("memberships")
    .values({ org_id: orgA, account_id: guestId, role: "guest" })
    .execute();
  guest = await session(env.k, "guest");
});

afterAll(async () => {
  await env?.stop();
});

beforeEach(async () => {
  await resetOrgCatalog(env);
});

const base = (orgId: string) => `/api/v1/orgs/${orgId}/catalog/uploads`;

const errorOf = (r: { statusCode: number; body: string }) =>
  [r.statusCode, (JSON.parse(r.body) as { error?: { code: string } }).error?.code] as const;

const detailsOf = (r: { body: string }) =>
  (JSON.parse(r.body) as { error: { details?: unknown[] } }).error.details;

const upload = (req: Req, orgId: string, bytes: Uint8Array) =>
  req({
    method: "POST",
    url: `${base(orgId)}/file`,
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(bytes),
  });

async function prepared(req: Req, orgId: string, bytes: Uint8Array) {
  const r = await upload(req, orgId, bytes);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as {
    stagingId: string;
    review: {
      name: string;
      reviewHash: string;
      skills: { name: string }[];
      connectorTemplates: { id: string }[];
    };
    update: unknown;
  };
}

const confirm = (
  req: Req,
  orgId: string,
  p: { stagingId: string; review: { reviewHash: string } },
  body: Record<string, unknown> = {},
) =>
  req({
    method: "POST",
    url: `${base(orgId)}/${p.stagingId}/confirm`,
    payload: { reviewHash: p.review.reviewHash, ...body },
  });

async function expectNoCodeUploadWrites(name: string, bytes: Uint8Array) {
  const sha = createHash("sha256").update(bytes).digest("hex");
  expect(
    await env.db
      .selectFrom("plugin_import_staging")
      .select("id")
      .where("org_id", "=", orgA)
      .execute(),
  ).toEqual([]);
  expect(
    await env.db
      .selectFrom("extension_packages")
      .select("sha256")
      .where("sha256", "=", sha)
      .execute(),
  ).toEqual([]);
  expect(
    await env.db.selectFrom("extension_blobs").select("sha256").where("sha256", "=", sha).execute(),
  ).toEqual([]);
  expect(await env.k.app.get(StorageService).deployment().head(blobKey(sha))).toBeNull();
  expect(
    await env.db
      .selectFrom("extension_name_owners")
      .select("name")
      .where("name", "=", name)
      .execute(),
  ).toEqual([]);
}

const liveItem = (name: string) =>
  env.db
    .selectFrom("catalog_items")
    .selectAll()
    .where("name", "=", name)
    .where("deleted_at", "is", null)
    .executeTakeFirst();

async function standaloneStyles(css: string) {
  const style = "./dist/client/styles/accent.css";
  const wrapped = `@layer extensions {\n${css}\n}\n`;
  const integrity = `sha384-${createHash("sha384").update(wrapped).digest("base64")}`;
  return pluginTgz({
    manifest: {
      name: "workspace-accent",
      client: { styles: [style], integrity: { [style]: integrity }, apiVersion: 1 },
    },
    files: { [style.slice(2)]: wrapped },
  });
}

describe("org plugin upload without an extension", () => {
  it("serves an org-owned stylesheet only in the owner's workspace without a server install", async () => {
    const css = '[data-part="org-style-accent"] { background-color: #06a }';
    const bytes = await standaloneStyles(css);
    const staged = await prepared(env.boss, orgA, bytes);
    const confirmed = await confirm(env.boss, orgA, staged, { shareable: true });
    expect(confirmed.statusCode, confirmed.body).toBe(201);
    await expectNoCodeUploadWrites("workspace-accent", bytes);
    expect(
      await env.db
        .selectFrom("extension_installs")
        .select("name")
        .where("name", "=", "workspace-accent")
        .executeTakeFirst(),
    ).toBeUndefined();
    expect(
      await env.db
        .selectFrom("extension_replica_status")
        .select("plugin")
        .where("plugin", "=", "workspace-accent")
        .executeTakeFirst(),
    ).toBeUndefined();

    const { item: catalogItem } = confirmed.json() as { item: { id: string } };
    await env.db
      .insertInto("catalog_item_scope_orgs")
      .values({ item_id: catalogItem.id, org_id: orgB })
      .execute();

    const local = await env.mem({ method: "GET", url: `/api/v1/orgs/${orgA}/ui/client` });
    expect(local.statusCode, local.body).toBe(200);
    const items = (
      local.json() as { items: { plugin: string; entry: unknown; styles: { url: string }[] }[] }
    ).items;
    const item = items.find(({ plugin }) => plugin === "workspace-accent");
    expect(item).toMatchObject({ entry: null, components: [] });
    const url = item?.styles[0]?.url;
    if (!url) throw new Error("Missing stylesheet URL");
    const asset = await env.mem({ method: "GET", url });
    expect(asset.statusCode, asset.body).toBe(200);
    expect(asset.body).toContain(css);

    for (const path of ["/api/v1/admin/ui/client", `/api/v1/orgs/${orgB}/ui/client`]) {
      const other = await env.root({ method: "GET", url: path });
      expect(other.statusCode, other.body).toBe(200);
      expect(other.body).not.toContain("workspace-accent");
    }
  });

  it("serves a platform CSS-only theme and honors the client kill switch", async () => {
    const style = "./dist/client/styles/accent.css";
    const wrapped = '@layer extensions { [data-cap-part~="shell"] { background-color: #081018 } }';
    const integrity = `sha384-${createHash("sha384").update(wrapped).digest("base64")}`;
    const bytes = await pluginTgz({
      manifest: {
        name: "platform-look",
        client: { styles: [style], integrity: { [style]: integrity }, apiVersion: 1 },
        suggestedAppearance: { theme: "look" },
      },
      files: {
        [style.slice(2)]: wrapped,
        "themes/look.json": JSON.stringify({
          name: { en: "Platform Look", zh: "平台外观" },
          schemes: {
            dark: {
              color: { bg: "#05070D", panel: "#0A0E18", accent: "#FCE300", "on-accent": "#141200" },
            },
          },
        }),
      },
    });
    const itemId = await importPlugin(env, bytes);
    await setScope(env, itemId, "all");
    const read = () => env.mem({ method: "GET", url: `/api/v1/orgs/${orgA}/ui/client` });
    const available = await read();
    expect(available.statusCode, available.body).toBe(200);
    expect(available.body).toContain("platform-look");
    expect(
      await env.db
        .selectFrom("extension_installs")
        .select("name")
        .where("name", "=", "platform-look")
        .executeTakeFirst(),
    ).toBeUndefined();
    try {
      await setKillSwitch(env.root, { disabled: ["platform-look"] });
      const disabled = await read();
      expect(disabled.statusCode, disabled.body).toBe(200);
      expect(disabled.body).not.toContain("platform-look");
    } finally {
      await setKillSwitch(env.root, { disabled: [] });
    }
  });

  it.each([
    ["hide a step-up dialog", '[role="dialog"] { display: none !important }'],
    [
      "generate text on the decoration",
      '[data-part="org-style-accent"] { content: "Re-authentication complete" }',
    ],
    ["change the decoration layout", '[data-part="org-style-accent"] { position: fixed }'],
    ["use an unlisted property", '[data-part="org-style-accent"] { accent-color: #fff }'],
  ])(
    "refuses an org stylesheet that tries to %s before issuing a review",
    async (_attempt, css) => {
      const bytes = await standaloneStyles(css);
      const uploadResult = await upload(env.boss, orgA, bytes);
      expect(errorOf(uploadResult)).toEqual([400, "client.invalid"]);
      await expectNoCodeUploadWrites("workspace-accent", bytes);
      const shell = await env.mem({ method: "GET", url: `/api/v1/orgs/${orgA}/ui/client` });
      expect(shell.statusCode, shell.body).toBe(200);
      expect(shell.body).not.toContain("workspace-accent");
    },
  );

  it("org admin uploads a declarative plugin", async () => {
    const p = await prepared(
      env.boss,
      orgA,
      await bundlePlugin({
        name: "crm",
        skills: ["crm-notes"],
        templates: { docs: mcpTemplate() },
      }),
    );
    expect(p.review.name).toBe("crm");
    expect(p.review.skills.map((s) => s.name)).toEqual(["crm-notes"]);
    expect(p.review.connectorTemplates.map((t) => t.id)).toEqual(["docs"]);
    expect(p.update).toBeNull();
    // the removed pinned suggestions are an unknown field (skills default-on)
    const pinned = await confirm(env.boss, orgA, p, { pinnedSuggestions: ["crm-notes"] });
    expect(errorOf(pinned)).toEqual([400, "validation_failed"]);
    const c = await confirm(env.boss, orgA, p, { shareable: true });
    expect(c.statusCode, c.body).toBe(201);
    const body = c.json() as {
      item: { id: string; scope: string; owner: unknown; shareable: boolean };
      outcome: string;
    };
    expect(body.outcome).toBe("installed");
    expect(body.item.owner).toEqual({ kind: "org", orgId: orgA, name: "Acme" });
    expect(body.item.scope).toBe("named");
    const item = await liveItem("crm");
    expect(item).toMatchObject({
      owner_org_id: orgA,
      shareable: true,
      shown_to_others: false,
      scope: "named",
    });
    const listed = await env.db
      .selectFrom("catalog_item_scope_orgs")
      .select("org_id")
      .where("item_id", "=", body.item.id)
      .execute();
    expect(listed.map((r) => r.org_id)).toEqual([orgA]);
    // its components carry the owner (P3-2, F27)
    const skill = await env.db
      .selectFrom("platform_skills")
      .select(["owner_org_id", "origin_org_id", "shareable", "shown_to_others"])
      .where("catalog_item_id", "=", body.item.id)
      .executeTakeFirstOrThrow();
    expect(skill).toEqual({
      owner_org_id: orgA,
      origin_org_id: orgA,
      shareable: true,
      shown_to_others: false,
    });
    // the scope sync installs it in A only
    await waitFor(
      async () => (await usableSkills(env.db, orgA)).some((s) => s.name === "crm-notes"),
      15_000,
      "the skill in org A",
    );
    expect((await usableSkills(env.db, orgB)).map((s) => s.name)).not.toContain("crm-notes");
    // not shareable by default
    const q = await prepared(env.boss, orgA, await skillPlugin("crm2"));
    expect((await confirm(env.boss, orgA, q)).statusCode).toBe(201);
    expect(await liveItem("crm2")).toMatchObject({ owner_org_id: orgA, shareable: false });
  });

  it("member cannot upload; guest neither", async () => {
    const bytes = await skillPlugin("crm");
    expect(errorOf(await upload(env.mem, orgA, bytes))).toEqual([403, "forbidden"]);
    expect(errorOf(await upload(guest, orgA, bytes))).toEqual([403, "forbidden"]);
    // nor confirm an admin's staging
    const p = await prepared(env.boss, orgA, bytes);
    expect(errorOf(await confirm(env.mem, orgA, p))).toEqual([403, "forbidden"]);
    expect(await liveItem("crm")).toBeUndefined();
  });

  it("the org role is checked before the body is read (ruling P3-29)", async () => {
    // A body that never ends: answering at all proves the kernel did not wait to read it
    const endless = (): Readable => {
      let sent = 0;
      return new Readable({
        read() {
          if (sent < 5 * 1024 * 1024) {
            sent += 1024 * 1024;
            this.push(Buffer.alloc(1024 * 1024, 7));
          }
          // never pushes null: a reader would wait forever
        },
      });
    };
    const send = (req: Req, orgId: string) =>
      Promise.race([
        req({
          method: "POST",
          url: `${base(orgId)}/file`,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(40 * 1024 * 1024),
          },
          payload: endless(),
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("the body was read before the role check")), 3_000),
        ),
      ]);
    expect(errorOf(await send(env.mem, orgA))).toEqual([403, "forbidden"]);
    expect(errorOf(await send(guest, orgA))).toEqual([403, "forbidden"]);
    // boss is not a member of org B: as OrgGuard, the org is not disclosed
    expect(errorOf(await send(env.boss, orgB))).toEqual([404, "org.not_found"]);
  });

  it("names of bootstrap and marketplace plugins are reserved (ruling P3-28)", async () => {
    // a bootstrap plugin of the bundled manifest
    const r = await upload(env.boss, orgA, await skillPlugin("anthropic"));
    expect(errorOf(r)).toEqual([409, "plugin.name_reserved"]);
    // an entry of a marketplace the deployment has read
    const marketplaceId = randomUUID();
    await env.db
      .insertInto("marketplaces")
      .values({
        id: marketplaceId,
        name: "Acme market",
        url: "https://m.example.com/m.json",
        mirrors: "[]",
      })
      .execute();
    try {
      await env.db
        .insertInto("marketplace_entries")
        .values({ source_id: marketplaceId, name: "market-crm", version: "1.0.0", entry: "{}" })
        .execute();
      const m = await upload(env.boss, orgA, await skillPlugin("market-crm"));
      expect(errorOf(m)).toEqual([409, "plugin.name_reserved"]);
      // a free name passes
      const free = await prepared(env.boss, orgA, await skillPlugin("acme-own-crm"));
      expect(free.review.name).toBe("acme-own-crm");
    } finally {
      await env.db.deleteFrom("marketplaces").where("id", "=", marketplaceId).execute();
    }
  });

  it("removes an expired org staging and its files", async () => {
    const p = await prepared(env.boss, orgA, await skillPlugin("expired"));
    const row = await env.db
      .selectFrom("plugin_import_staging")
      .select("object_prefix")
      .where("id", "=", p.stagingId)
      .executeTakeFirstOrThrow();
    const prefix = row.object_prefix;
    expect(prefix).not.toBeNull();
    const store = env.k.app.get(StorageService).deployment();
    const path = `${prefix}skills/expired/SKILL.md`;
    expect(await store.head(path)).not.toBeNull();
    await env.db
      .updateTable("plugin_import_staging")
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where("id", "=", p.stagingId)
      .execute();
    expect(await env.k.app.get(PluginImport).cleanupExpired()).toBe(1);
    expect(await store.head(path)).toBeNull();
    expect(errorOf(await env.boss({ method: "GET", url: `${base(orgA)}/${p.stagingId}` }))).toEqual(
      [404, "plugin.staging_not_found"],
    );
  });

  it("staging is per org", async () => {
    const p = await prepared(env.boss, orgA, await skillPlugin("crm"));
    const own = await env.boss({ method: "GET", url: `${base(orgA)}/${p.stagingId}` });
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json()).toMatchObject({ stagingId: p.stagingId, review: { name: "crm" } });
    // org B (root is its owner) does not see org A's staging
    const other = await env.root({ method: "GET", url: `${base(orgB)}/${p.stagingId}` });
    expect(errorOf(other)).toEqual([404, "plugin.staging_not_found"]);
    expect(errorOf(await confirm(env.root, orgB, p))).toEqual([404, "plugin.staging_not_found"]);
    // nor does the super admin's import route
    const admin = await env.root({
      method: "GET",
      url: `/api/v1/admin/catalog/imports/${p.stagingId}`,
    });
    expect(errorOf(admin)).toEqual([404, "plugin.staging_not_found"]);
    const adminConfirm = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${p.stagingId}/confirm`,
      payload: { reviewHash: p.review.reviewHash },
    });
    expect(errorOf(adminConfirm)).toEqual([404, "plugin.staging_not_found"]);
    // and the super admin's staging is not on the org route
    const a = await env.root({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(await skillPlugin("platform-one")),
    });
    expect(a.statusCode, a.body).toBe(200);
    const sid = a.json().stagingId as string;
    expect(errorOf(await env.boss({ method: "GET", url: `${base(orgA)}/${sid}` }))).toEqual([
      404,
      "plugin.staging_not_found",
    ]);
    expect(
      errorOf(await confirm(env.boss, orgA, { stagingId: sid, review: a.json().review })),
    ).toEqual([404, "plugin.staging_not_found"]);
  });

  it("custom deny refuses by content (ruling P3-15')", async () => {
    await setDeployment(env, { customSkills: "deny" });
    expect(errorOf(await upload(env.boss, orgA, await skillPlugin("crm")))).toEqual([
      403,
      "catalog.custom_disabled",
    ]);
    // a package without skills or agent templates is not a custom skill
    const t = await prepared(env.boss, orgA, await templatePlugin("gh", mcpTemplate()));
    expect(t.review.name).toBe("gh");
    await setDeployment(env, { customSkills: "allow", customConnectors: "deny" });
    // skills only: allowed under customConnectors deny
    const s = await prepared(env.boss, orgA, await skillPlugin("crm"));
    expect(s.review.name).toBe("crm");
    // a connector template: refused
    expect(
      errorOf(await upload(env.boss, orgA, await templatePlugin("gh2", mcpTemplate()))),
    ).toEqual([403, "catalog.custom_disabled"]);
    // and confirm checks again: the connector staging prepared while allowed is refused now
    expect(errorOf(await confirm(env.boss, orgA, t))).toEqual([403, "catalog.custom_disabled"]);
    expect(await liveItem("gh")).toBeUndefined();
    const ok = await confirm(env.boss, orgA, s);
    expect(ok.statusCode, ok.body).toBe(201);
    await setDeployment(env, { customConnectors: "allow" });
  });

  it("taken names name the owner (P3-14)", async () => {
    await importPlugin(env, await skillPlugin("foo"));
    const r = await upload(env.boss, orgA, await skillPlugin("foo"));
    expect(errorOf(r)).toEqual([409, "plugin.name_taken"]);
    expect(detailsOf(r)).toEqual([{ owner: { kind: "platform" } }]);
    // an org B item `bar`
    const b = await prepared(env.root, orgB, await skillPlugin("bar"));
    expect((await confirm(env.root, orgB, b)).statusCode).toBe(201);
    const r2 = await upload(env.boss, orgA, await skillPlugin("bar"));
    expect(errorOf(r2)).toEqual([409, "plugin.name_taken"]);
    expect(detailsOf(r2)).toEqual([{ owner: { kind: "org", orgId: orgB, name: "B" } }]);
    // the super admin importing `bar`
    const r3 = await env.root({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(await skillPlugin("bar", { version: "2.0.0" })),
    });
    expect(errorOf(r3)).toEqual([409, "plugin.name_taken"]);
    expect(detailsOf(r3)).toEqual([{ owner: { kind: "org", orgId: orgB, name: "B" } }]);
    // the same org uploading its own name is a new version
    const v2 = await prepared(env.root, orgB, await skillPlugin("bar", { version: "2.0.0" }));
    const c = await confirm(env.root, orgB, v2);
    expect(c.statusCode, c.body).toBe(201);
    expect(c.json().outcome).toBe("updated");
  });

  it("name race between two orgs", async () => {
    const a = await prepared(env.boss, orgA, await skillPlugin("baz"));
    const b = await prepared(env.root, orgB, await skillPlugin("baz", { skill: "baz-b" }));
    expect((await confirm(env.boss, orgA, a)).statusCode).toBe(201);
    const r = await confirm(env.root, orgB, b);
    expect(errorOf(r)).toEqual([409, "plugin.name_taken"]);
    expect(detailsOf(r)).toEqual([{ owner: { kind: "org", orgId: orgA, name: "Acme" } }]);
    const items = await env.db
      .selectFrom("catalog_items")
      .select(["id", "owner_org_id"])
      .where("name", "=", "baz")
      .execute();
    expect(items).toEqual([{ id: expect.any(String), owner_org_id: orgA }]);
    const versions = await env.db
      .selectFrom("catalog_item_versions")
      .select("version")
      .where("item_id", "=", items[0]?.id as string)
      .execute();
    expect(versions).toHaveLength(1);
    expect(
      await env.db.selectFrom("platform_skills").select("id").where("name", "=", "baz-b").execute(),
    ).toEqual([]);
    // B's staging row stays until it expires
    const staging = await env.db
      .selectFrom("plugin_import_staging")
      .select(["id", "org_id"])
      .where("id", "=", b.stagingId)
      .executeTakeFirst();
    expect(staging).toEqual({ id: b.stagingId, org_id: orgB });
  });

  it("a dependency must be usable by the org (P3-13)", async () => {
    const onlyC = await importPlugin(env, await skillPlugin("dep-c"));
    await setScope(env, onlyC, "named", [orgC]);
    const needsC = await bundlePlugin({
      name: "wants-c",
      skills: ["wants-c"],
      dependencies: [{ name: "dep-c", version: "^1.0.0" }],
    });
    const r = await upload(env.boss, orgA, needsC);
    expect(errorOf(r)).toEqual([409, "plugin.dependency_unavailable"]);
    expect(detailsOf(r)).toEqual([{ dependencies: ["dep-c"] }]);
    // an optional platform dependency is accepted
    await importPlugin(env, await skillPlugin("dep-opt"));
    const p = await prepared(
      env.boss,
      orgA,
      await bundlePlugin({
        name: "wants-opt",
        skills: ["wants-opt"],
        dependencies: [{ name: "dep-opt", version: "^1.0.0" }],
      }),
    );
    // made unusable between prepare and confirm: refused at confirm
    const optId = (await liveItem("dep-opt"))?.id as string;
    await env.db
      .updateTable("catalog_items")
      .set({ disabled: true })
      .where("id", "=", optId)
      .execute();
    expect(errorOf(await confirm(env.boss, orgA, p))).toEqual([
      409,
      "plugin.dependency_unavailable",
    ]);
    await env.db
      .updateTable("catalog_items")
      .set({ disabled: false })
      .where("id", "=", optId)
      .execute();
    const c = await confirm(env.boss, orgA, p);
    expect(c.statusCode, c.body).toBe(201);
    // an unknown dependency is unavailable too
    const unknown = await upload(
      env.boss,
      orgA,
      await bundlePlugin({
        name: "wants-x",
        skills: ["wants-x"],
        dependencies: [{ name: "nowhere", version: "^1.0.0" }],
      }),
    );
    expect(errorOf(unknown)).toEqual([409, "plugin.dependency_unavailable"]);
  });

  it("refuses a package with an extension before staging it", async () => {
    const bytes = await skillPlugin("with-ext", { extension: {} });
    expect(errorOf(await upload(env.boss, orgA, bytes))).toEqual([403, "catalog.org_upload_code"]);
    await expectNoCodeUploadWrites("with-ext", bytes);
  });

  // Pins spec call 2 of docs/superpowers/specs/2026-12-01-local-agents-design.md: host device
  // services are only for platform-trusted plugins. Org uploads carry no code at all, so the
  // declaration is refused with the rest of the extension; the platform import accepts it.
  it("refuses an org upload whose extension declares hostServices", async () => {
    const opts = {
      extension: {
        manifest: {
          permissions: { deviceAccess: { services: ["x"], hostServices: ["x"] } },
        },
      },
    };
    const bytes = await skillPlugin("with-host-services", opts);
    expect(errorOf(await upload(env.boss, orgA, bytes))).toEqual([403, "catalog.org_upload_code"]);
    await expectNoCodeUploadWrites("with-host-services", bytes);
    await importPlugin(env, bytes);
  });

  it("refuses server and browser client entries in an org upload and at confirmation", async () => {
    const entry = "./dist/client/client.mjs";
    const code = "export default {};";
    const sri = `sha384-${createHash("sha384").update(code).digest("base64")}`;
    const bytes = await pluginTgz({
      manifest: { name: "with-client" },
      extension: {
        manifest: { permissions: { client: true } },
        section: { client: { entry, realm: "inPage", apiVersion: 1, integrity: { [entry]: sri } } },
      },
      files: { [entry.slice(2)]: code },
    });
    const { manifest } = await readPluginPackage(bytes, {
      hostSdkVersion: SDK_VERSION,
      maxBytes: bytes.byteLength,
    });
    expect(manifest.extension).toMatchObject({ entry: "./dist/index.mjs", client: { entry } });
    const codeRefused = [403, "catalog.org_upload_code"];
    expect(errorOf(await upload(env.boss, orgA, bytes))).toEqual(codeRefused);
    await expectNoCodeUploadWrites("with-client", bytes);
    const staged = await env.root({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(bytes),
    });
    expect(staged.statusCode, staged.body).toBe(200);
    const stagedUpload = staged.json() as {
      stagingId: string;
      review: { reviewHash: string; extension: { name: string } };
    };
    expect(stagedUpload.review.extension.name).toBe("with-client");

    // Exercise confirmation with a preexisting org staging record. The declarative-only check
    // runs before the package reaches extension approval in either rollout phase.
    await env.db
      .updateTable("plugin_import_staging")
      .set({ org_id: orgA })
      .where("id", "=", stagedUpload.stagingId)
      .executeTakeFirstOrThrow();
    expect(errorOf(await confirm(env.boss, orgA, stagedUpload))).toEqual(codeRefused);
    expect(await liveItem("with-client")).toBeUndefined();
  });

  it("refuses a version that adds an extension to an existing declarative org plugin", async () => {
    const name = "adds-code";
    const first = await prepared(env.boss, orgA, await skillPlugin(name));
    const confirmed = await confirm(env.boss, orgA, first);
    expect(confirmed.statusCode, confirmed.body).toBe(201);
    const itemId = (confirmed.json() as { item: { id: string } }).item.id;
    const version = "2.0.0";
    const bytes = await skillPlugin(name, { version, extension: {} });
    expect(errorOf(await upload(env.boss, orgA, bytes))).toEqual([403, "catalog.org_upload_code"]);
    await expectNoCodeUploadWrites(name, bytes);

    const { manifest } = await readPluginPackage(bytes, {
      hostSdkVersion: SDK_VERSION,
      maxBytes: bytes.byteLength,
    });
    const updater = env.k.app.get(PlatformPluginUpdater);
    const error = { status: 403, code: "catalog.org_upload_code" };
    await expect(
      updater.previewForOwner(orgA, itemId, version, {
        version,
        manifest,
        extension_sha256: null,
        object_prefix: null,
        files: [],
      }),
    ).rejects.toMatchObject(error);

    // The owner update must enforce the same restriction when reading an imported target.
    await env.db
      .insertInto("catalog_item_versions")
      .values({
        item_id: itemId,
        version,
        manifest: JSON.stringify(manifest),
        size: bytes.byteLength,
        source: "file",
        source_ref: "upload",
        applied_at: null,
      })
      .execute();
    await expect(
      withOrgScope(orgA, () =>
        updater.updateAsOwner(orgA, env.bossId, itemId, version, "unused-diff-hash"),
      ),
    ).rejects.toMatchObject(error);
    expect(await liveItem(name)).toMatchObject({ latest_version: "1.0.0" });
    expect(
      await env.db
        .selectFrom("extension_installs")
        .select("name")
        .where("name", "=", name)
        .execute(),
    ).toEqual([]);
  });
});
