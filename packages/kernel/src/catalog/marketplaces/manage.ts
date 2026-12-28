import { randomUUID } from "node:crypto";
import type { BootstrapExtraMarketplace } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { ConfigError } from "../../config/types.js";
import { DEPLOYMENT_SECRETS_ORG } from "../../extensions/deployment-config-store.js";
import { audit } from "../../identity/audit.js";
import {
  builtinErr,
  checkGitFields,
  checkName,
  checkToken,
  checkUrls,
  checkUsername,
  configManagedErr,
  extraMarketplaceRow,
  marketplaceForm,
  notFound,
} from "./helpers.js";
import type { MarketplacesHost } from "./host.js";
import {
  type ActorOpts,
  type AddMarketplaceInput,
  CONFIG_MARKETPLACE_PREFIX,
  type MarketplaceCredentials,
  type MarketplaceView,
  OFFICIAL_MARKETPLACE_ID,
  OFFICIAL_MARKETPLACE_NAME,
  type SourceRow,
  tokenKey,
  type UpdateMarketplacePatch,
  type WriteAddInput,
  type WriteUpdatePatch,
} from "./types.js";

function compareById(a: { id: string }, b: { id: string }): number {
  if (a.id < b.id) return -1;
  return a.id > b.id ? 1 : 0;
}

/**
 * Creates / updates the official marketplace from config (name, URL, its form per
 * {@link marketplaceForm}, mirrors; the admin's enable switch is left alone). Called by every
 * replica at start; idempotent. A changed URL or form drops the ETag and the last git commit, so
 * the next refresh reads everything (the entries stay until then). A git URL with mirrors is a
 * config error (the config schema refuses it first; checked again here for configs built
 * without the schema).
 */
export async function syncOfficialMarketplace(host: MarketplacesHost): Promise<void> {
  const o = host.config.get().marketplaces.official;
  const { form, url } = marketplaceForm(o.url);
  if (form === "git" && o.mirrors.length > 0) {
    throw new ConfigError(
      "invalid configuration:\n  - marketplaces.official.mirrors: a git marketplace has no mirrors (point marketplaces.official.url at a mirror repository instead)",
    );
  }
  const mirrors = JSON.stringify(o.mirrors);
  const same = sql<boolean>`marketplaces.url = excluded.url AND marketplaces.form = excluded.form`;
  await host.db
    .insertInto("marketplaces")
    .values({
      id: OFFICIAL_MARKETPLACE_ID,
      name: OFFICIAL_MARKETPLACE_NAME,
      url,
      form,
      mirrors,
      builtin: true,
      enabled: true,
    })
    .onConflict((oc) =>
      oc.column("id").doUpdateSet({
        name: OFFICIAL_MARKETPLACE_NAME,
        url,
        form,
        // the official marketplace follows the remote HEAD
        ref: null,
        mirrors,
        builtin: true,
        etag: sql<string | null>`CASE WHEN ${same} THEN marketplaces.etag ELSE NULL END`,
        last_commit: sql<
          string | null
        >`CASE WHEN ${same} THEN marketplaces.last_commit ELSE NULL END`,
      }),
    )
    .execute();
}

/**
 * Upserts the marketplaces of the extra bootstrap manifest (spec 2026-11-20 §5): one row
 * `config:<name>` each with `managed = 'config'`; name, URL (its form per
 * {@link marketplaceForm}), ref and username follow the file, the admin's enable switch is left
 * alone, and a changed URL, form or ref drops the ETag and the last commit. The token stays in
 * `marketplaces.tokens[name]`, never in the secrets table (a token an admin set while the row
 * was demoted is deleted when it becomes managed again). A managed row whose name left the
 * file is kept as an ordinary custom marketplace (`managed = NULL`, so no token). Called by
 * every replica at start; idempotent. An invalid entry -> {@link ConfigError}, nothing written.
 * `undefined` (this process has no extra manifest) writes nothing and demotes nothing: such a
 * process may have read no managed row before another replica's sync committed (ruling R16), so
 * only a configured extra manifest (an empty one included) removes a marketplace. Returns the
 * names of the rows it demoted.
 */
export async function syncExtraMarketplaces(
  host: MarketplacesHost,
  marketplaces: readonly BootstrapExtraMarketplace[] | undefined,
): Promise<string[]> {
  if (marketplaces === undefined) return [];
  const allow = host.config.get().marketplaces.allowInsecureLoopback;
  const rows = marketplaces
    .map((m) => extraMarketplaceRow(m, allow))
    // one lock order for every replica
    .sort(compareById);
  const ids = rows.map((r) => r.id);
  if (new Set(ids).size !== ids.length) {
    throw new ConfigError(
      "invalid configuration:\n  - bootstrap.extraManifest: marketplace names must be unique",
    );
  }
  const t = host.db;
  const same = sql<boolean>`marketplaces.url = excluded.url AND marketplaces.form = excluded.form AND marketplaces.ref IS NOT DISTINCT FROM excluded.ref`;
  for (const r of rows) {
    await t
      .insertInto("marketplaces")
      .values({ ...r, mirrors: "[]", builtin: false, enabled: true, managed: "config" })
      .onConflict((oc) =>
        oc.column("id").doUpdateSet({
          name: r.name,
          url: r.url,
          form: r.form,
          ref: r.ref,
          username: r.username,
          mirrors: "[]",
          builtin: false,
          managed: "config",
          etag: sql<string | null>`CASE WHEN ${same} THEN marketplaces.etag ELSE NULL END`,
          last_commit: sql<
            string | null
          >`CASE WHEN ${same} THEN marketplaces.last_commit ELSE NULL END`,
        }),
      )
      .execute();
    // A managed row's token lives only in the config: drop one an admin set while the row was
    // demoted, so it never follows the file's URL to another origin
    await host.secrets().delete(DEPLOYMENT_SECRETS_ORG, tokenKey(r.id));
  }
  let gone = t.updateTable("marketplaces").set({ managed: null }).where("managed", "=", "config");
  if (ids.length > 0) gone = gone.where("id", "not in", ids);
  const demoted = await gone.returning("name").execute();
  for (const r of rows) await host.backfillBootstrapItems(r.id);
  return demoted.map((d) => d.name).sort();
}

/**
 * Names the managed marketplace on the platform items the bootstrap step imported from it before
 * its row existed (`capybara bootstrap` runs before the first start, and `marketplace_id` is a
 * foreign key): a live item without a marketplace whose latest version came from the bootstrap
 * with a `source_ref` of `<id>:…` (a git entry of that marketplace). Then the catalog tracks its
 * updates like an import from the marketplace. Idempotent.
 */
export async function backfillBootstrapCatalogItems(
  host: MarketplacesHost,
  id: string,
): Promise<void> {
  const prefix = `${id.replace(/[\\%_]/g, (c) => `\\${c}`)}:%`;
  await host.db
    .updateTable("catalog_items as i")
    .set({ marketplace_id: id })
    .where("i.owner_org_id", "is", null)
    .where("i.marketplace_id", "is", null)
    .where("i.deleted_at", "is", null)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("catalog_item_versions as v")
          .select("v.item_id")
          .whereRef("v.item_id", "=", "i.id")
          .whereRef("v.version", "=", "i.latest_version")
          .where("v.source", "=", "bootstrap")
          .where("v.source_ref", "like", prefix),
      ),
    )
    .execute();
}

/**
 * Adds a custom marketplace (audit `marketplace.added`). URL and mirrors must be https,
 * without user info. The form follows {@link marketplaceForm}; a git marketplace may name a `ref`
 * (branch or tag, default the remote HEAD) and has no mirrors.
 */
export async function addMarketplace(
  host: MarketplacesHost,
  actor: string,
  input: AddMarketplaceInput,
  opts: ActorOpts = {},
): Promise<MarketplaceView> {
  const allow = host.config.get().marketplaces.allowInsecureLoopback;
  const name = checkName(input.name);
  const { form, url } = marketplaceForm(input.url, input.form);
  checkUrls(url, input.mirrors ?? [], allow);
  checkGitFields(form, input.ref ?? null, input.mirrors ?? []);
  if (input.token !== undefined) checkToken(input.token);
  const username = checkUsername(input.username);
  const id = randomUUID();
  await host.writeAdd(actor, id, { ...input, name, form, url, username }, opts);
  return host.get(id);
}

/**
 * The read-only checks of {@link addMarketplace}, for the `Platform` tool's precheck (before the
 * card): the name, URL and git fields as `add` checks them (throws `validation_failed`), then the
 * source that has the same URL and ref already, if any (adding a duplicate is allowed; the tool
 * points the agent at the existing source instead).
 */
export async function checkAddMarketplace(
  host: MarketplacesHost,
  input: { name: string; url: string; ref?: string },
): Promise<{ id: string; name: string } | null> {
  const allow = host.config.get().marketplaces.allowInsecureLoopback;
  checkName(input.name);
  const { form, url } = marketplaceForm(input.url);
  checkUrls(url, [], allow);
  checkGitFields(form, input.ref ?? null, []);
  const same = await host.db
    .selectFrom("marketplaces")
    .select(["id", "name"])
    .where("url", "=", url)
    .where("ref", input.ref === undefined ? "is" : "=", input.ref ?? null)
    .executeTakeFirst();
  return same ?? null;
}

export async function writeAddMarketplace(
  host: MarketplacesHost,
  actor: string,
  id: string,
  input: WriteAddInput,
  opts: ActorOpts,
): Promise<void> {
  const { name, url, form } = input;
  const t = host.db;
  await host.adminLock.lockAndAuthorize(actor);
  await t
    .insertInto("marketplaces")
    .values({
      id,
      name,
      url,
      form,
      ref: input.ref ?? null,
      mirrors: JSON.stringify(input.mirrors ?? []),
      builtin: false,
      enabled: true,
      username: input.username,
      created_by: actor,
    })
    .execute();
  if (input.token !== undefined) {
    await host.secrets().set(DEPLOYMENT_SECRETS_ORG, tokenKey(id), input.token);
  }
  await audit(t, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    action: "marketplace.added",
    target: id,
    detail: {
      name,
      url,
      form,
      ...(input.ref !== undefined && { ref: input.ref }),
      mirrors: input.mirrors ?? [],
      ...(input.username !== null && { username: input.username }),
      hasToken: input.token !== undefined,
      ...opts.auditDetail,
    },
  });
}

export async function updateMarketplace(
  host: MarketplacesHost,
  actor: string,
  id: string,
  patch: UpdateMarketplacePatch,
  opts: ActorOpts = {},
): Promise<MarketplaceView> {
  const name = patch.name !== undefined ? checkName(patch.name) : undefined;
  await host.writeUpdate(actor, id, name, patch, opts);
  return host.get(id);
}

function hasNonEnableEdits(name: string | undefined, patch: WriteUpdatePatch): boolean {
  return (
    name !== undefined ||
    patch.url !== undefined ||
    patch.form !== undefined ||
    patch.ref !== undefined ||
    patch.mirrors !== undefined ||
    patch.token !== undefined ||
    patch.username !== undefined
  );
}

function resolveUpdatedFields(
  row: SourceRow,
  patch: WriteUpdatePatch,
  allowInsecureLoopback: boolean,
): {
  url: string;
  form: SourceRow["form"];
  ref: string | null;
  mirrors: string[];
  username: string | null;
} {
  const target =
    patch.url !== undefined || patch.form !== undefined
      ? marketplaceForm(patch.url ?? row.url, patch.form)
      : { form: row.form, url: row.url };
  // Switching form clears the other form's fields unless the patch sets them: the ref when
  // becoming http, the mirrors when becoming git
  const switched = target.form !== row.form;
  let ref = row.ref;
  if (patch.ref !== undefined) ref = patch.ref;
  else if (switched && target.form === "http") ref = null;
  const mirrors = patch.mirrors ?? (switched && target.form === "git" ? [] : row.mirrors);
  checkUrls(target.url, mirrors, allowInsecureLoopback);
  checkGitFields(target.form, ref, mirrors);
  if (typeof patch.token === "string") checkToken(patch.token);
  const username =
    patch.username === undefined ? row.username : checkUsername(patch.username ?? undefined);
  return { url: target.url, form: target.form, ref, mirrors, username };
}

function computeRowPatch(
  row: SourceRow,
  name: string | undefined,
  next: {
    url: string;
    form: SourceRow["form"];
    ref: string | null;
    mirrors: string[];
    username: string | null;
  },
  enabled: boolean | undefined,
): { set: Record<string, unknown>; changed: string[] } {
  const changed: string[] = [];
  const set: Record<string, unknown> = {};
  const record = (field: string, value: unknown) => {
    set[field] = value;
    changed.push(field);
  };
  if (name !== undefined && name !== row.name) record("name", name);
  if (next.url !== row.url) record("url", next.url);
  if (next.form !== row.form) record("form", next.form);
  if (next.ref !== row.ref) record("ref", next.ref);
  if (set.url !== undefined || set.form !== undefined || set.ref !== undefined) {
    set.etag = null;
    set.last_commit = null;
  }
  if (JSON.stringify(next.mirrors) !== JSON.stringify(row.mirrors)) {
    record("mirrors", JSON.stringify(next.mirrors));
  }
  if (next.username !== row.username) record("username", next.username);
  if (enabled !== undefined && enabled !== row.enabled) record("enabled", enabled);
  return { set, changed };
}

async function applyTokenPatch(
  host: MarketplacesHost,
  id: string,
  token: string | null | undefined,
): Promise<boolean> {
  if (token === undefined) return false;
  const secrets = host.secrets();
  const had = (await secrets.get(DEPLOYMENT_SECRETS_ORG, tokenKey(id))) !== null;
  if (token === null) {
    if (!had) return false;
    await secrets.delete(DEPLOYMENT_SECRETS_ORG, tokenKey(id));
    return true;
  }
  await secrets.set(DEPLOYMENT_SECRETS_ORG, tokenKey(id), token);
  return true;
}

export async function writeUpdateMarketplace(
  host: MarketplacesHost,
  actor: string,
  id: string,
  name: string | undefined,
  patch: WriteUpdatePatch,
  opts: ActorOpts,
): Promise<void> {
  const t = host.db;
  await host.adminLock.lockAndAuthorize(actor);
  const row = (await t
    .selectFrom("marketplaces")
    .selectAll()
    .where("id", "=", id)
    .forUpdate()
    .executeTakeFirst()) as unknown as SourceRow | undefined;
  if (!row) throw notFound();
  const editsMore = hasNonEnableEdits(name, patch);
  if (row.builtin && editsMore) throw builtinErr("changed");
  if (row.managed === "config" && editsMore) throw configManagedErr("changed");
  const next = resolveUpdatedFields(
    row,
    patch,
    host.config.get().marketplaces.allowInsecureLoopback,
  );
  const { set, changed } = computeRowPatch(row, name, next, patch.enabled);
  if (Object.keys(set).length > 0) {
    await t.updateTable("marketplaces").set(set).where("id", "=", id).execute();
  }
  if (await applyTokenPatch(host, id, patch.token)) {
    changed.push("token");
  }
  if (changed.length === 0) return;
  await audit(t, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    action: "marketplace.updated",
    target: id,
    detail: {
      changed,
      ...(set.enabled !== undefined && { enabled: set.enabled }),
      ...(set.url !== undefined && { url: set.url }),
      ...(set.form !== undefined && { form: set.form }),
      ...(set.ref !== undefined && { ref: set.ref }),
      ...(set.username !== undefined && { username: set.username }),
      ...opts.auditDetail,
    },
  });
}

/**
 * Deletes a custom marketplace (audit `marketplace.removed`): its cached entries and token
 * are deleted; imported catalog items are kept (their marketplace becomes null). Official can
 * only be disabled -> `marketplace.builtin`; a config-managed one ->
 * `marketplace.config_managed`.
 */
export async function removeMarketplace(
  host: MarketplacesHost,
  actor: string,
  id: string,
  opts: ActorOpts = {},
): Promise<void> {
  const t = host.db;
  await host.adminLock.lockAndAuthorize(actor);
  const row = await t
    .selectFrom("marketplaces")
    .select(["builtin", "managed", "name", "url"])
    .where("id", "=", id)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw notFound();
  if (row.builtin) throw builtinErr("deleted");
  if (row.managed === "config") throw configManagedErr("deleted");
  await t.deleteFrom("marketplaces").where("id", "=", id).execute();
  await host.secrets().delete(DEPLOYMENT_SECRETS_ORG, tokenKey(id));
  await audit(t, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    action: "marketplace.removed",
    target: id,
    detail: { name: row.name, url: row.url, ...opts.auditDetail },
  });
}

/**
 * The git / http credential of a marketplace: none for official; a config-managed one's token
 * from `marketplaces.tokens[name]` (never the secrets table); a custom one's from secrets. The
 * username is the stored one (absent: the default `x-access-token`). Missing -> `{}`.
 */
export async function readMarketplaceCredentials(
  host: MarketplacesHost,
  id: string,
): Promise<MarketplaceCredentials> {
  const row = await host.db
    .selectFrom("marketplaces")
    .select(["id", "builtin", "managed", "username"])
    .where("id", "=", id)
    .executeTakeFirst();
  return row === undefined ? {} : host.credentialsOf(row);
}

export async function resolveMarketplaceCredentials(
  host: MarketplacesHost,
  row: Pick<SourceRow, "id" | "builtin" | "managed" | "username">,
): Promise<MarketplaceCredentials> {
  if (row.builtin) return {};
  const token =
    row.managed === "config"
      ? host.configToken(row.id)
      : ((await host.secrets().get(DEPLOYMENT_SECRETS_ORG, tokenKey(row.id))) ?? undefined);
  return {
    ...(token !== undefined && { token }),
    ...(row.username !== null && { username: row.username }),
  };
}

/** The `marketplaces.tokens` entry of a config-managed marketplace (`config:<name>`). */
export function readConfigToken(host: MarketplacesHost, id: string): string | undefined {
  if (!id.startsWith(CONFIG_MARKETPLACE_PREFIX)) return undefined;
  const tokens = host.config.get().marketplaces.tokens;
  const name = id.slice(CONFIG_MARKETPLACE_PREFIX.length);
  return Object.hasOwn(tokens, name) ? tokens[name] : undefined;
}
