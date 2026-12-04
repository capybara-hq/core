import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { ISOLATED_REVOKED_TOPIC } from "../../src/extensions/lifecycle-topics.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { KERNEL_BUS } from "../../src/infra/tokens.js";
import { createOrg } from "../helpers/runs.js";
import { type OrgEnv, seedPlugin, startOrgEnv } from "./org-env.js";

const { CatalogService } = await import("../../src/catalog/catalog.service.js");
const { CatalogScopeService } = await import("../../src/catalog/catalog-scope.service.js");
const { OwnedItems } = await import("../../src/catalog/owned-items.js");
const { PlatformPluginUpdater } = await import("../../src/catalog/plugin-upgrade.js");
const { PluginScopeSync } = await import("../../src/catalog/scope-sync.js");
const { ScopeWriter } = await import("../../src/catalog/scope-writer.js");

let env: OrgEnv;
let otherOrg: string;

beforeAll(async () => {
  env = await startOrgEnv();
  otherOrg = await createOrg(env.root, "Catalog subscriber");
});

afterAll(async () => {
  await env?.stop();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function watchHints() {
  const bus = env.k.app.get<ExtensionContext["bus"]>(KERNEL_BUS);
  const publish = vi.spyOn(bus, "publish");
  return () => publish.mock.calls.filter(([topic]) => topic === ISOLATED_REVOKED_TOPIC);
}

function expectCatalogHint(hints: Parameters<ExtensionContext["bus"]["publish"]>[]) {
  expect(hints).toEqual([
    [ISOLATED_REVOKED_TOPIC, expect.objectContaining({ catalog: true, orgId: undefined })],
  ]);
}

async function assertTransactionalHint(write: () => Promise<unknown>): Promise<unknown> {
  const tx = env.k.app.get(TransactionHost);
  const hints = watchHints();
  const rollback = new Error("Abort the catalog change");
  const run = <T>(fn: () => Promise<T>) =>
    asPlatform("test a catalog grant refresh", () => tx.run(fn));

  await expect(
    run(async () => {
      await write();
      expect(hints()).toEqual([]);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  expect(hints()).toEqual([]);

  const result = await run(write);
  expectCatalogHint(hints());
  return result;
}

it("announces replacement of plugin scope only after commit", async () => {
  const item = await seedPlugin(env, { name: "hint-scope", skills: [], templates: false });
  const scope = env.k.app.get(ScopeWriter);
  await assertTransactionalHint(() =>
    scope.replaceScope({ kind: "plugin", id: item, scope: "named", orgs: [otherOrg] }),
  );
});

it("announces deployment disablement only after commit", async () => {
  const item = await seedPlugin(env, { name: "hint-disable", skills: [], templates: false });
  const scope = env.k.app.get(ScopeWriter);
  await assertTransactionalHint(() => scope.setDisabled({ kind: "plugin", id: item }, true));
});

it("announces unsharing an owned catalog item only after commit", async () => {
  const item = await seedOwnedItem("hint-unshare");
  const scope = env.k.app.get(CatalogScopeService);
  await assertTransactionalHint(() => scope.setShareable(item, false));
});

it("announces soft deletion and dependency-edge retirement only after commit", async () => {
  const item = await seedPlugin(env, { name: "hint-delete", skills: [], templates: false });
  const catalog = env.k.app.get(CatalogService);
  expect(await assertTransactionalHint(() => catalog.removeIn(null, item))).toEqual({
    name: "hint-delete",
  });
});

it("announces an owner-deleted transfer only after commit", async () => {
  const item = await seedOwnedItem("hint-transfer");
  const owned = env.k.app.get(OwnedItems);
  expect(
    await assertTransactionalHint(() =>
      owned.transferOrRemove({ kind: "plugin", id: item }, "owner_deleted", null),
    ),
  ).toBe("transferred");
});

it("announces removal of a connector template during upgrade only after commit", async () => {
  const name = "hint-connector-removal";
  const item = await seedPlugin(env, { name, skills: [], templates: true });
  const version = "2.0.0";
  await seedPlugin(env, { name, addTo: item, version, skills: [], templates: false });
  const updater = env.k.app.get(PlatformPluginUpdater);
  const { diffHash, components } = await asPlatform("preview the catalog test upgrade", () =>
    updater.preview(item, version),
  );
  expect(components).toContainEqual(
    expect.objectContaining({ kind: "connector_template", change: "removed" }),
  );
  const hints = watchHints();
  const sync = vi.spyOn(env.k.app.get(PluginScopeSync), "enqueueItem");
  sync.mockRejectedValueOnce(new Error("Abort after the connector template write"));
  const update = () =>
    asPlatform("apply the catalog test upgrade", () =>
      updater.update(null, item, { version, diffHash }),
    );
  await expect(update()).rejects.toMatchObject({ code: "plugin.upgrade_failed" });
  expect(hints()).toEqual([]);
  const template = () =>
    env.db
      .selectFrom("platform_connector_templates")
      .select("deleted_at")
      .where("catalog_item_id", "=", item)
      .executeTakeFirstOrThrow();
  expect((await template()).deleted_at).toBeNull();

  await update();
  expect((await template()).deleted_at).not.toBeNull();
  expectCatalogHint(hints());
});

async function seedOwnedItem(name: string): Promise<string> {
  const item = await seedPlugin(env, { name, skills: [], templates: false });
  await env.db
    .updateTable("catalog_items")
    .set({ owner_org_id: env.orgId, shareable: true, scope: "all" })
    .where("id", "=", item)
    .execute();
  await env.db
    .updateTable("catalog_item_versions")
    .set({ applied_at: new Date() })
    .where("item_id", "=", item)
    .execute();
  return item;
}
