import { ToolError } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import {
  CatalogDisabledBody,
  CatalogIdPathParams,
  CatalogScope,
  CatalogScopeBody,
  CatalogScopeOrgs,
  CatalogShownBody,
} from "../../catalog/admin-catalog.schemas.js";
import type { AppearanceResult, AppearanceService } from "../../catalog/appearance.service.js";
import type { CatalogService } from "../../catalog/catalog.service.js";
import type { CatalogScopeService, ScopePreview } from "../../catalog/catalog-scope.service.js";
import { ApiError } from "../../errors.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { ThemesService } from "../../themes/themes.service.js";
import { defineOperation, type PlatformOperation, type PrecheckResult } from "../operation.js";
import { precheckBy, viaAgent } from "./errors.js";
import { assertNotOtherOrgs, OTHER_ORG } from "./other-orgs.js";
import { localized, orElse } from "./summary.js";

/** A platform catalog item id (`:id` of the admin routes), named `itemId` like the org's. */
const ItemId = CatalogIdPathParams.shape.id.max(100);

/** `plugins.set-shown` on a plugin an org owns. */
export const ORG_OWNED =
  "An org owns this plugin and manages who sees it; the super admin changes that in the admin console, not here.";

/**
 * Skills the change would offer twice, one line per org (the org named: platform data, spec §14.5
 * item 1); the plugins already using a name are counted, never named (they may be another org's
 * own plugins).
 */
const conflictText = (cs: ScopePreview["conflicts"]): string =>
  cs
    .map(
      (c) =>
        `skill "${c.name}" is already used in org ${c.orgName} (${c.plugins.length > 0 ? `${c.plugins.length} plugin(s)` : "its own skill"})`,
    )
    .join("; ");

/**
 * The card of an "apply this plugin's appearance" operation (client extensions spec §6.5), from the
 * route's dry run: the theme it sets (its name), the slots it replaces and how many were skipped.
 */
export function appearanceSummary(
  level: "platform" | "org",
  plugin: { zh: string; en: string },
  r: AppearanceResult,
  theme: { zh: string; en: string } | null,
): { zh: string; en: string } {
  const zh: string[] = [];
  const en: string[] = [];
  if (r.theme !== null && theme !== null) {
    zh.push(`${level === "platform" ? "平台" : "本组织"}默认主题改为「${theme.zh}」`);
    en.push(`${level === "platform" ? "platform" : "org"} default theme becomes "${theme.en}"`);
  }
  if (r.replacements.length > 0) {
    const slots = r.replacements.map((x) => x.slot).join(", ");
    zh.push(`替换 ${slots}`);
    en.push(`replaces ${slots}`);
  }
  if (r.skipped.length > 0) {
    zh.push(`跳过 ${r.skipped.length} 项`);
    en.push(`${r.skipped.length} skipped`);
  }
  if (zh.length === 0) {
    return {
      zh: `插件「${plugin.zh}」的外观已经应用，没有改动`,
      en: `The appearance of plugin "${plugin.en}" is applied already; nothing changes`,
    };
  }
  return {
    zh: `应用插件「${plugin.zh}」的外观：${zh.join("；")}`,
    en: `Apply the appearance of plugin "${plugin.en}": ${en.join("; ")}`,
  };
}

/** A scope preview as the admin console shows it (orgs named); conflicting plugins counted. */
const previewBrief = (p: ScopePreview) => ({
  affected: p.affected,
  agentsAffected: p.affected.reduce((n, a) => n + a.agents.length, 0),
  needsConfig: p.needsConfig,
  replaced: p.replaced,
  conflicts: p.conflicts.map((c) => ({
    orgId: c.orgId,
    orgName: c.orgName,
    name: c.name,
    skills: c.skills,
    plugins: c.plugins.length,
  })),
  scopeHash: p.scopeHash,
});

export interface CatalogAdminItemsDeps {
  catalog: CatalogService;
  scope: CatalogScopeService;
  kdb: KernelDb;
  appearance: AppearanceService;
  themes: ThemesService;
}

/** The precheck refusal of another org's private plugin (the phase-1 rule), else null. */
async function otherOrgs(
  kdb: KernelDb,
  itemId: string,
  orgId: string,
): Promise<PrecheckResult | null> {
  try {
    await assertNotOtherOrgs(kdb.db, itemId, orgId);
    return null;
  } catch {
    return { ok: false, code: "catalog.item_not_found", message: OTHER_ORG };
  }
}

/** Whether an org owns the item (its owner org manages it, not the super admin's agent). */
async function orgOwned(kdb: KernelDb, itemId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(itemId)) return false;
  const row = await kdb.db
    .selectFrom("catalog_items")
    .select("owner_org_id")
    .where("id", "=", itemId)
    .executeTakeFirst();
  return row?.owner_org_id != null;
}

/**
 * A name conflict the service found at write time (the precheck skipped, or a change landed in
 * between) without the plugins it names, which may be another org's own: the same error code,
 * the orgs and skill names from the current preview, the plugins counted, no details.
 */
async function withoutPluginNames<T>(
  scope: CatalogScopeService,
  itemId: string,
  target: { scope: "all" | "optional" | "named"; orgs?: string[] } | { disabled: true } | null,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (e) {
    if (
      !(e instanceof ApiError) ||
      (e.code !== "plugin.skill_conflict" && e.code !== "agent_template.name_taken")
    ) {
      throw e;
    }
    const conflicts = await orElse(
      async () => (target === null ? [] : (await scope.preview(itemId, target)).conflicts),
      [] as ScopePreview["conflicts"],
    );
    throw new ApiError(
      e.code,
      conflicts.length > 0
        ? `The change would offer a name twice: ${conflictText(conflicts)}`
        : "The change would offer a skill or agent template name twice in an org that already uses it",
    );
  }
}

/** The precheck refusal of an unknown or deleted item (`catalog.get` includes deleted ones). */
async function live(catalog: CatalogService, itemId: string): Promise<PrecheckResult> {
  let deleted = false;
  const r = await precheckBy(async () => {
    deleted = (await catalog.get(itemId)).item.deletedAt !== null;
  });
  if (!r.ok) return r;
  return deleted
    ? { ok: false, code: "catalog.item_not_found", message: "Catalog item not found" }
    : { ok: true };
}

/** The item's names for a card, or the id when it cannot be read. */
function names(catalog: CatalogService, itemId: string): Promise<{ zh: string; en: string }> {
  return orElse(
    async () => {
      const { item } = await catalog.get(itemId);
      return localized(item.displayName, item.name);
    },
    { zh: itemId, en: itemId },
  );
}

/** Platform catalog item operations (scope, disable, visibility, delete, appearance). */
export function buildCatalogAdminItemOps(deps: CatalogAdminItemsDeps): PlatformOperation[] {
  const { catalog, scope, kdb, appearance, themes } = deps;
  return [
    defineOperation({
      id: "plugins.scope-preview",
      description:
        "Preview changing where a platform plugin is on (super admin): a scope (all: every org; optional: orgs switch it on; named: only the orgs listed, with orgs) or disabled: true (off everywhere). Returns the orgs that lose it (with the agents there), the components it takes back, name conflicts, and the scopeHash plugins.set-scope or plugins.set-disabled needs. Nothing is written; show the preview to the person first.",
      input: z
        .object({
          itemId: ItemId,
          scope: CatalogScope.optional(),
          orgs: CatalogScopeOrgs.optional(),
          disabled: z.literal(true).optional(),
        })
        .strict()
        .refine((b) => (b.disabled === true) !== (b.scope !== undefined), {
          message: "send either scope (with orgs for named) or disabled: true",
        })
        .refine((b) => b.disabled === undefined || b.orgs === undefined, {
          message: "orgs: only allowed with scope named",
          path: ["orgs"],
        }),
      example: { itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c", scope: "optional" },
      authz: { superAdmin: true },
      mirrors: ["POST /api/v1/admin/catalog/items/:id/scope/preview"],
      renames: { itemId: "id" },
      confirm: "read",
      errors: [
        {
          code: "catalog.item_not_found",
          next: "Check the plugin id with plugins.platform-list.",
        },
        {
          code: "plugin.builtin",
          next: "A built-in plugin is on in every org; its scope cannot change and it cannot be disabled.",
        },
        {
          code: "validation_failed",
          next: "Pass existing org ids in orgs (only with scope named); the orgs operations list them.",
        },
      ],
      run: async (input, ctx) => {
        await assertNotOtherOrgs(kdb.db, input.itemId, ctx.orgId);
        const p = await scope.preview(
          input.itemId,
          input.scope === undefined
            ? { disabled: true }
            : { scope: input.scope, ...(input.orgs !== undefined && { orgs: input.orgs }) },
        );
        return previewBrief(p);
      },
    }),
    defineOperation({
      id: "plugins.set-scope",
      description:
        "Change where a platform plugin is on (super admin), for every org at once: pass the scope (and orgs for named) and the scopeHash plugins.scope-preview returned for that same target. Orgs that lose it have it removed by the scope sync; a preview that is out of date is refused. This operation only narrows: a scope reaching orgs the current one does not is not applied (applied: false) and you widen it yourself in the admin console, where it opens.",
      input: z.object({ itemId: ItemId, ...CatalogScopeBody.shape }).strict(),
      example: {
        itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c",
        scope: "optional",
        scopeHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
      authz: { superAdmin: true },
      mirrors: ["PUT /api/v1/admin/catalog/items/:id/scope"],
      renames: { itemId: "id" },
      confirm: "platform",
      errors: [
        {
          code: "catalog.item_not_found",
          next: "Check the plugin id with plugins.platform-list.",
        },
        {
          code: "plugin.builtin",
          next: "A built-in plugin is on in every org; its scope cannot change and it cannot be disabled.",
        },
        {
          code: "plugin.scope_stale",
          next: "Call plugins.scope-preview again with the same target, show the new preview, and call again with its scopeHash.",
        },
        {
          code: "plugin.skill_conflict",
          next: "Those orgs already have a skill of that name: narrow the target (scope named without them) or have the name resolved in those orgs, then preview again.",
        },
      ],
      precheck: async (i, ctx) => {
        const other = await otherOrgs(kdb, i.itemId, ctx.orgId);
        if (other !== null) return other;
        let hash = "";
        let conflicts: ScopePreview["conflicts"] = [];
        const r = await precheckBy(async () => {
          const p = await scope.preview(i.itemId, {
            scope: i.scope,
            ...(i.orgs !== undefined && { orgs: i.orgs }),
          });
          hash = p.scopeHash;
          conflicts = p.conflicts;
        });
        if (!r.ok) return r;
        if (conflicts.length > 0) {
          return {
            ok: false,
            code: "plugin.skill_conflict",
            message: `The change would offer a skill twice: ${conflictText(conflicts)}`,
          };
        }
        return hash === i.scopeHash
          ? { ok: true }
          : {
              ok: false,
              code: "plugin.scope_stale",
              message: "What this change affects has changed since the preview",
            };
      },
      summary: async (i) => {
        const [n, p] = await Promise.all([
          names(catalog, i.itemId),
          scope.preview(i.itemId, {
            scope: i.scope,
            ...(i.orgs !== undefined && { orgs: i.orgs }),
          }),
        ]);
        const named = i.scope === "named" ? `（${i.orgs?.length ?? 0} 个组织）` : "";
        const namedEn = i.scope === "named" ? ` (${i.orgs?.length ?? 0} orgs)` : "";
        return {
          zh: `把平台插件「${n.zh}」的范围改为 ${i.scope}${named}：${p.affected.length} 个组织将失去它`,
          en: `Change the scope of platform plugin "${n.en}" to ${i.scope}${namedEn}: ${p.affected.length} orgs lose it`,
        };
      },
      run: async (input, ctx) => {
        await assertNotOtherOrgs(kdb.db, input.itemId, ctx.orgId);
        const target = {
          scope: input.scope,
          ...(input.orgs !== undefined && { orgs: input.orgs }),
        };
        try {
          return {
            applied: true,
            item: await withoutPluginNames(scope, input.itemId, target, () =>
              scope.setScope(
                ctx.actorAccountId,
                input.itemId,
                { ...target, scopeHash: input.scopeHash },
                // the Platform tool only narrows; widening is the person's, on the web
                { auditDetail: viaAgent("plugins.set-scope", ctx), onlyNarrows: true },
              ),
            ),
          };
        } catch (e) {
          if (e instanceof ApiError && e.code === "plugin.scope_widening_not_allowed") {
            return { applied: false, code: e.code, message: e.message };
          }
          throw e;
        }
      },
      handoff: (input, result) =>
        (result as { applied?: boolean } | null)?.applied === false
          ? {
              kind: "handoff",
              title: {
                zh: "在管理后台扩大插件范围",
                en: "Widen the plugin's scope in the admin console",
              },
              target: { type: "link", url: `/admin/plugins/${encodeURIComponent(input.itemId)}` },
            }
          : null,
    }),
    defineOperation({
      id: "plugins.set-disabled",
      description:
        "Disable a platform plugin everywhere, or enable it again (super admin). Disabling needs the scopeHash of plugins.scope-preview with disabled: true (the scope sync then removes it from every org; its scope and the org switches are kept); enabling needs none.",
      input: z
        .object({ itemId: ItemId, ...CatalogDisabledBody.shape })
        .strict()
        .refine((b) => !b.disabled || b.scopeHash !== undefined, {
          message: "scopeHash: required when disabling (plugins.scope-preview with disabled: true)",
          path: ["scopeHash"],
        }),
      example: { itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c", disabled: false },
      authz: { superAdmin: true },
      mirrors: ["PUT /api/v1/admin/catalog/items/:id/disabled"],
      renames: { itemId: "id" },
      confirm: "platform",
      errors: [
        {
          code: "catalog.item_not_found",
          next: "Check the plugin id with plugins.platform-list.",
        },
        {
          code: "plugin.builtin",
          next: "A built-in plugin is on in every org; its scope cannot change and it cannot be disabled.",
        },
        {
          code: "plugin.scope_stale",
          next: "Call plugins.scope-preview again with the same target, show the new preview, and call again with its scopeHash.",
        },
      ],
      precheck: async (i, ctx) => {
        const other = await otherOrgs(kdb, i.itemId, ctx.orgId);
        if (other !== null) return other;
        if (!i.disabled) return live(catalog, i.itemId);
        let hash = "";
        const r = await precheckBy(async () => {
          hash = (await scope.preview(i.itemId, { disabled: true })).scopeHash;
        });
        if (!r.ok) return r;
        return hash === i.scopeHash
          ? { ok: true }
          : {
              ok: false,
              code: "plugin.scope_stale",
              message: "What disabling affects has changed since the preview",
            };
      },
      summary: async (i) => {
        const n = await names(catalog, i.itemId);
        if (!i.disabled) {
          return {
            zh: `在平台上重新启用插件「${n.zh}」`,
            en: `Enable platform plugin "${n.en}" again`,
          };
        }
        const p = await scope.preview(i.itemId, { disabled: true });
        return {
          zh: `在平台上停用插件「${n.zh}」：从 ${p.affected.length} 个组织移除`,
          en: `Disable platform plugin "${n.en}": removed from ${p.affected.length} orgs`,
        };
      },
      run: async (input, ctx) => {
        await assertNotOtherOrgs(kdb.db, input.itemId, ctx.orgId);
        return {
          item: await withoutPluginNames(scope, input.itemId, null, () =>
            scope.setDisabled(
              ctx.actorAccountId,
              input.itemId,
              {
                disabled: input.disabled,
                ...(input.scopeHash !== undefined && { scopeHash: input.scopeHash }),
              },
              { auditDetail: viaAgent("plugins.set-disabled", ctx) },
            ),
          ),
        };
      },
    }),
    defineOperation({
      id: "plugins.set-shown",
      description:
        "Show or hide a named platform plugin to the orgs outside its list (super admin): shown, they see it and can request it; hidden, they do not (pending requests stay). Never makes it usable anywhere. A plugin an org owns (shared or not) is managed by that org and refused here (the admin console still can).",
      input: z.object({ itemId: ItemId, ...CatalogShownBody.shape }).strict(),
      example: { itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c", shownToOthers: true },
      authz: { superAdmin: true },
      mirrors: ["PUT /api/v1/admin/catalog/items/:id/shown"],
      renames: { itemId: "id" },
      confirm: "platform",
      errors: [
        {
          code: "catalog.item_not_found",
          next: "Check the plugin id with plugins.platform-list.",
        },
        {
          code: "catalog.org_owned",
          next: "An org owns this plugin and manages who sees it; leave it to that org, or use the admin console.",
        },
      ],
      precheck: async (i, ctx) => {
        const other = await otherOrgs(kdb, i.itemId, ctx.orgId);
        if (other !== null) return other;
        if (await orgOwned(kdb, i.itemId)) {
          return { ok: false, code: "catalog.org_owned", message: ORG_OWNED };
        }
        return live(catalog, i.itemId);
      },
      summary: async (i) => {
        const n = await names(catalog, i.itemId);
        return i.shownToOthers
          ? {
              zh: `向名单外的组织展示平台插件「${n.zh}」（可申请）`,
              en: `Show platform plugin "${n.en}" to orgs outside its list (requestable)`,
            }
          : {
              zh: `对名单外的组织隐藏平台插件「${n.zh}」`,
              en: `Hide platform plugin "${n.en}" from orgs outside its list`,
            };
      },
      run: async (input, ctx) => {
        await assertNotOtherOrgs(kdb.db, input.itemId, ctx.orgId);
        if (await orgOwned(kdb, input.itemId)) throw new ToolError(ORG_OWNED);
        return {
          item: await scope.setShown(ctx.actorAccountId, input.itemId, input.shownToOthers, {
            auditDetail: viaAgent("plugins.set-shown", ctx),
          }),
        };
      },
    }),
    defineOperation({
      id: "plugins.delete",
      description:
        "Delete a platform catalog plugin (super admin): it leaves the catalog and its pending requests are cancelled; what orgs installed from it stays installed. A plugin whose extension is enabled on the platform is refused (catalog.extension_enabled): disable the extension first with extensions.platform-disable. To take it away from orgs, use plugins.set-disabled or plugins.set-scope instead.",
      input: z.object({ itemId: ItemId }).strict(),
      example: { itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c" },
      authz: { superAdmin: true },
      mirrors: ["DELETE /api/v1/admin/catalog/items/:id"],
      renames: { itemId: "id" },
      confirm: "platform",
      errors: [
        {
          code: "catalog.item_not_found",
          next: "Check the plugin id with plugins.platform-list.",
        },
        {
          code: "catalog.extension_enabled",
          next: "The plugin's extension (named in the message) is still enabled on the platform: disable it first with extensions.platform-disable (or with the deployment switch on the extension's page in the admin console), then delete the plugin again.",
        },
      ],
      precheck: async (i, ctx) => {
        const other = await otherOrgs(kdb, i.itemId, ctx.orgId);
        if (other !== null) return other;
        const itemLive = await live(catalog, i.itemId);
        if (!itemLive.ok) return itemLive;
        return precheckBy(() => catalog.assertRemovable(i.itemId));
      },
      summary: async (i) => {
        const { item } = await catalog.get(i.itemId);
        const n = localized(item.displayName, item.name);
        return {
          zh: `从平台目录删除插件「${n.zh}」（${item.enabledOrgs} 个组织中已安装的内容保留）`,
          en: `Delete plugin "${n.en}" from the platform catalog (what ${item.enabledOrgs} orgs installed stays)`,
        };
      },
      run: async (input, ctx) => {
        await assertNotOtherOrgs(kdb.db, input.itemId, ctx.orgId);
        await catalog.remove(ctx.actorAccountId, input.itemId, {
          auditDetail: viaAgent("plugins.delete", ctx),
        });
        return { deleted: input.itemId };
      },
    }),
    defineOperation({
      id: "plugins.platform-apply-appearance",
      description:
        "Apply a platform plugin's suggested appearance (super admin; the admin console's \"Apply this plugin's appearance\" action): in one step, its theme becomes the platform default theme and each component it suggests replaces the built-in block of its slot (shell.brand, conversation.empty, conversation.composer.frame) in the platform arrangement; orgs that set their own keep theirs. The card shows exactly what changes; a theme that cannot be the platform default (scope not all, or off in an org) refuses the whole call, a component that is not available is skipped.",
      input: z.object({ itemId: ItemId }).strict(),
      example: { itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c" },
      authz: { superAdmin: true },
      mirrors: ["POST /api/v1/admin/catalog/items/:id/appearance"],
      renames: { itemId: "id" },
      // the route's dry run is this operation's card and precheck, never a confirmed call
      omits: ["dryRun"],
      confirm: "platform",
      rememberable: false,
      errors: [
        {
          code: "catalog.item_not_found",
          next: "Check the plugin id with plugins.platform-list; only a plugin whose plugin.json has suggestedAppearance can be applied.",
        },
        {
          code: "theme.not_available",
          next: "The plugin's theme cannot be the platform default: give it scope all (plugins.component-scope-preview, then plugins.set-component-scope) and make sure no org switched it off, then apply again.",
        },
      ],
      precheck: async (i, ctx) => {
        const other = await otherOrgs(kdb, i.itemId, ctx.orgId);
        if (other !== null) return other;
        return precheckBy(() =>
          appearance.apply({ platform: true }, i.itemId, { accountId: ctx.actorAccountId }, true),
        );
      },
      summary: async (i, ctx) => {
        const [n, r] = await Promise.all([
          names(catalog, i.itemId),
          appearance.apply({ platform: true }, i.itemId, { accountId: ctx.actorAccountId }, true),
        ]);
        const theme = r.theme && localized(await themes.nameOf(r.theme.to), r.theme.to);
        return appearanceSummary("platform", n, r, theme);
      },
      run: async (input, ctx) => {
        await assertNotOtherOrgs(kdb.db, input.itemId, ctx.orgId);
        return appearance.apply(
          { platform: true },
          input.itemId,
          {
            accountId: ctx.actorAccountId,
            auditDetail: viaAgent("plugins.platform-apply-appearance", ctx),
          },
          false,
        );
      },
    }),
  ];
}
