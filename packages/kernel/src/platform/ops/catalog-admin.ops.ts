import { ToolError } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import {
  CatalogDisabledBody,
  CatalogGitImportBody,
  CatalogIdPathParams,
  CatalogNpmImportBody,
  CatalogScope,
  CatalogScopeBody,
  CatalogScopeOrgs,
  CatalogShownBody,
  CatalogStagingPathParams,
} from "../../catalog/admin-catalog.schemas.js";
import { type AppearanceResult, AppearanceService } from "../../catalog/appearance.service.js";
import { CatalogService } from "../../catalog/catalog.service.js";
import { CatalogScopeService, type ScopePreview } from "../../catalog/catalog-scope.service.js";
import { PlatformImportUpdate } from "../../catalog/platform-import-update.js";
import { PluginImport, type PluginReview } from "../../catalog/plugin-import.js";
import { ApiError } from "../../errors.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { ThemesService } from "../../themes/themes.service.js";
import { FileRefSchema } from "../file-ref.js";
import { defineOperation, type HandoffView, type PrecheckResult } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import { precheckBy, viaAgent } from "./errors.js";
import { assertNotOtherOrgs, OTHER_ORG } from "./other-orgs.js";
import { localized, named, orElse } from "./summary.js";

/** A platform catalog item id (`:id` of the admin routes), named `itemId` like the org's. */
const ItemId = CatalogIdPathParams.shape.id.max(100);
const StagingId = CatalogStagingPathParams.shape.stagingId.max(100);

/** `plugins.set-shown` on a plugin an org owns. */
export const ORG_OWNED =
  "An org owns this plugin and manages who sees it; the super admin changes that in the admin console, not here.";

/** Where the person confirms a staged import (the admin console's import review). */
export const reviewUrl = (stagingId: string) => `/admin/plugins/import?staging=${stagingId}`;

/**
 * The link card of a prepared import (platform web parity spec §6): the review page of its staged
 * import, titled by the plugin's name. Null when the result carries no staging id.
 */
export const importHandoff = (result: unknown): HandoffView | null => {
  const r = result as { stagingId?: unknown; review?: { name?: unknown } } | null;
  if (typeof r?.stagingId !== "string") return null;
  const name = typeof r.review?.name === "string" ? named(r.review.name) : null;
  return {
    kind: "handoff",
    title:
      name === null
        ? { zh: "审阅插件的权限", en: "Review the plugin's permissions" }
        : { zh: `审阅插件 ${name} 的权限`, en: `Review the permissions of plugin ${name}` },
    target: { type: "link", url: reviewUrl(r.stagingId) },
  };
};

/** What only a person does with a staged import, after reading its review on the web. */
export const CONFIRM_ON_WEB =
  "Nothing is imported yet. Give the person the reviewUrl: they read the review (the extension's permissions among it) and confirm the import on the web. Confirming approves extension permissions, which only a person does.";

/** A staged import's review as the model needs it: what it brings, not the files themselves. */
export const reviewBrief = (r: PluginReview) => ({
  name: r.name,
  version: r.version,
  displayName: r.displayName ?? null,
  publisher: r.publisher,
  description: r.description,
  format: r.format,
  source: { kind: r.source.kind, ref: r.source.ref },
  extension:
    r.extension === undefined
      ? null
      : {
          name: r.extension.name,
          version: r.extension.version,
          action: r.extension.action,
          deployed: r.extension.deployed,
          currentVersion: r.extension.currentVersion,
          sensitive: r.extension.sensitive,
          addedPermissions: r.extension.added,
          warnings: r.extension.warnings.length,
        },
  skills: r.skills.map((s) => s.name),
  connectorTemplates: r.connectorTemplates.map((t) => t.id),
  agentTemplates: (r.agentTemplates ?? []).map((t) => t.name),
  dependencies: r.dependencies,
});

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

/**
 * The super admin's platform catalog operations of the `Platform` tool (spec §14.2, §14.5 item
 * 1): prepare an import from npm or git and read its review (a person confirms it on the web: the
 * confirm approves extension permissions), preview and change a plugin's scope, disable or enable
 * it on the platform, show or hide it, and delete it. Platform plugins and the org's own come with
 * the admin console's data in full (orgs named); another org's own plugin is refused (the phase-1
 * rule), and the plugins in a name conflict are counted, never named.
 */
@Injectable()
export class CatalogAdminOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(CatalogScopeService) private readonly scope: CatalogScopeService,
    @Inject(PluginImport) private readonly pluginImport: PluginImport,
    @Inject(PlatformImportUpdate) private readonly importUpdate: PlatformImportUpdate,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(AppearanceService) private readonly appearance: AppearanceService,
    @Inject(ThemesService) private readonly themes: ThemesService,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}

  /** The precheck refusal of another org's private plugin (the phase-1 rule), else null. */
  private async otherOrgs(itemId: string, orgId: string): Promise<PrecheckResult | null> {
    try {
      await assertNotOtherOrgs(this.kdb.db, itemId, orgId);
      return null;
    } catch {
      return { ok: false, code: "catalog.item_not_found", message: OTHER_ORG };
    }
  }

  /** Whether an org owns the item (its owner org manages it, not the super admin's agent). */
  private async orgOwned(itemId: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(itemId)) return false;
    const row = await this.kdb.db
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
  private async withoutPluginNames<T>(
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
        async () => (target === null ? [] : (await this.scope.preview(itemId, target)).conflicts),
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
  private async live(itemId: string): Promise<PrecheckResult> {
    let deleted = false;
    const r = await precheckBy(async () => {
      deleted = (await this.catalog.get(itemId)).item.deletedAt !== null;
    });
    if (!r.ok) return r;
    return deleted
      ? { ok: false, code: "catalog.item_not_found", message: "Catalog item not found" }
      : { ok: true };
  }

  /** The item's names for a card, or the id when it cannot be read. */
  private names(itemId: string): Promise<{ zh: string; en: string }> {
    return orElse(
      async () => {
        const { item } = await this.catalog.get(itemId);
        return localized(item.displayName, item.name);
      },
      { zh: itemId, en: itemId },
    );
  }

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "plugins.import-npm",
        description:
          "Prepare importing a plugin from the platform's npm registry into the catalog (super admin): fetches and checks the package (version: a version, dist-tag or range; default latest) and stages it for 24 hours. Returns what it brings and a reviewUrl; nothing is imported until the person confirms it there.",
        input: CatalogNpmImportBody.strict(),
        example: { package: "@acme/capybara-plugin-crm" },
        authz: { superAdmin: true },
        mirrors: ["POST /api/v1/admin/catalog/import/npm"],
        confirm: "platform",
        errors: [
          {
            code: "catalog.version_exists",
            next: "This version is in the catalog already: update the plugin to it with plugins.update-preview.",
          },
          {
            code: "catalog.name_conflict",
            next: "A catalog plugin of this name comes from another npm package; check the package name.",
          },
          {
            code: "catalog.marketplace_item",
            next: "This plugin belongs to a marketplace; import the new version from that marketplace instead.",
          },
          {
            code: "catalog.invalid_manifest",
            next: "The package is not a valid plugin (the details list each problem); tell the person.",
          },
          {
            code: "packages.npm_failed",
            next: "The registry could not be reached or has no such version; check the name and version, or try again later.",
          },
        ],
        summary: (i) => ({
          zh: `从 npm 准备导入插件 ${i.package}${i.version !== undefined ? `@${i.version}` : ""}（确认在网页上进行）`,
          en: `Prepare importing plugin ${i.package}${i.version !== undefined ? `@${i.version}` : ""} from npm (confirmed on the web)`,
        }),
        run: async (input, ctx) => {
          const r = await this.pluginImport.prepareNpm(
            ctx.actorAccountId,
            {
              package: input.package,
              ...(input.version !== undefined && { version: input.version }),
            },
            { auditDetail: viaAgent("plugins.import-npm", ctx) },
          );
          return {
            stagingId: r.stagingId,
            review: reviewBrief(r.review),
            reviewUrl: reviewUrl(r.stagingId),
            next: CONFIRM_ON_WEB,
          };
        },
        handoff: (_i, result) => importHandoff(result),
      }),
      defineOperation({
        id: "plugins.import-file",
        description:
          "Prepare importing a plugin package into the catalog (super admin): a .tgz plugin package of this conversation, e.g. one you packed in the sandbox and delivered with Deliver, passed as file: { fileId }; at most the deployment's package limit. Checks the whole plugin and stages it for 24 hours. Returns what it brings and a reviewUrl; nothing is imported until the person confirms it there.",
        input: z.object({ file: FileRefSchema }).strict(),
        example: { file: { fileId: "0b9f2c4e-1d3a-4c55-9e0a-7a2f6d1c8b11" } },
        authz: { superAdmin: true },
        mirrors: ["POST /api/v1/admin/catalog/import/file"],
        // the route's raw body
        extras: ["file"],
        confirm: "platform",
        errors: [
          {
            code: "catalog.version_exists",
            next: "This version is in the catalog already: update the plugin to it with plugins.update-preview, or raise the version and pack it again.",
          },
          {
            code: "catalog.name_conflict",
            next: "A catalog plugin of this name comes from another npm package; check the package name.",
          },
          {
            code: "catalog.marketplace_item",
            next: "This plugin belongs to a marketplace; import the new version from that marketplace instead.",
          },
          {
            code: "catalog.invalid_manifest",
            next: "The package is not a valid plugin (the details list each problem); fix it, pack and deliver it again.",
          },
        ],
        fileRef: (i) => ({
          ref: i.file,
          // the route takes the raw bytes whatever their type (a delivered .tgz is
          // application/octet-stream); the package reader checks them
          limits: { maxBytes: this.config.get().packages.maxBytes },
        }),
        summary: (_i, ctx) => {
          const f = named(ctx.file?.name ?? "?");
          return {
            zh: `准备从文件「${f}」导入插件（确认在网页上进行）`,
            en: `Prepare importing a plugin from the file "${f}" (confirmed on the web)`,
          };
        },
        run: async (_input, ctx) => {
          const f = ctx.file;
          if (f === undefined) throw new Error("plugins.import-file: the file is missing");
          const r = await this.pluginImport.prepare(
            ctx.actorAccountId,
            f.bytes,
            { kind: "file", ref: "upload" },
            { auditDetail: viaAgent("plugins.import-file", ctx) },
          );
          return {
            stagingId: r.stagingId,
            review: reviewBrief(r.review),
            reviewUrl: reviewUrl(r.stagingId),
            next: CONFIRM_ON_WEB,
          };
        },
        handoff: (_i, result) => importHandoff(result),
      }),
      defineOperation({
        id: "plugins.import-git",
        description:
          "Prepare importing a plugin straight from git into the catalog (super admin; a one-off, no marketplace): url is an https git URL or owner/repo, ref a branch, tag or commit (default the remote HEAD), path the plugin's directory (default the root). Stages it for 24 hours and returns what it brings and a reviewUrl; nothing is imported until the person confirms it there.",
        input: CatalogGitImportBody,
        example: { url: "acme/capybara-plugin-crm", ref: "v1.2.0" },
        authz: { superAdmin: true },
        mirrors: ["POST /api/v1/admin/catalog/import/git"],
        confirm: "platform",
        errors: [
          {
            code: "marketplace.git_failed",
            next: "The repository could not be read: check the URL and ref, or try again later.",
          },
          {
            code: "marketplace.private_address",
            next: "The URL points at a private address, which the platform refuses; use a public https URL.",
          },
          {
            code: "catalog.version_exists",
            next: "This version is in the catalog already: update the plugin to it with plugins.update-preview.",
          },
          {
            code: "catalog.marketplace_item",
            next: "This plugin belongs to a marketplace; import the new version from that marketplace instead.",
          },
          {
            code: "catalog.invalid_manifest",
            next: "The directory is not a valid plugin (the details list each problem); check path, or tell the person.",
          },
        ],
        summary: (i) => ({
          zh: `从 git 准备导入插件 ${i.url}${i.ref !== undefined ? `#${i.ref}` : ""}${i.path !== undefined ? ` ${i.path}` : ""}（确认在网页上进行）`,
          en: `Prepare importing plugin ${i.url}${i.ref !== undefined ? `#${i.ref}` : ""}${i.path !== undefined ? ` ${i.path}` : ""} from git (confirmed on the web)`,
        }),
        run: async (input, ctx) => {
          const r = await this.catalog.importFromGit(
            ctx.actorAccountId,
            {
              url: input.url,
              ...(input.ref !== undefined && { ref: input.ref }),
              ...(input.path !== undefined && { path: input.path }),
            },
            { auditDetail: viaAgent("plugins.import-git", ctx) },
          );
          return {
            stagingId: r.stagingId,
            review: reviewBrief(r.review),
            reviewUrl: reviewUrl(r.stagingId),
            next: CONFIRM_ON_WEB,
          };
        },
        handoff: (_i, result) => importHandoff(result),
      }),
      defineOperation({
        id: "plugins.import-review",
        description:
          "Read a staged platform import (super admin): what the plugin brings (extension and its added permissions, skills, connector and agent templates, dependencies) and the reviewUrl where the person confirms it.",
        input: z.object({ stagingId: StagingId }).strict(),
        example: { stagingId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c" },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/catalog/imports/:stagingId"],
        // The person chooses and reviews a custom scope in the import wizard.
        omits: ["scope", "orgs"],
        confirm: "read",
        errors: [
          {
            code: "plugin.staging_not_found",
            next: "The staged import expired (24 hours) or was confirmed already: prepare it again with plugins.import-npm or plugins.import-git.",
          },
        ],
        run: async (input) => {
          const r = await this.pluginImport.staged(input.stagingId);
          return {
            stagingId: r.stagingId,
            review: reviewBrief(r.review),
            ...(r.permissionsMismatch !== undefined && {
              permissionsMismatch: r.permissionsMismatch,
            }),
            reviewUrl: reviewUrl(r.stagingId),
            next: CONFIRM_ON_WEB,
          };
        },
      }),
      defineOperation({
        id: "plugins.import-update-preview",
        description:
          "Preview what a staged new version of an installed platform plugin does as the platform update (super admin): every component's change, the extension step and the org connectors it touches. Nothing is imported or changed; the person confirms the review and the update together on the web (reviewUrl).",
        input: z.object({ stagingId: StagingId }).strict(),
        example: { stagingId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c" },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/catalog/imports/:stagingId/update-preview"],
        confirm: "read",
        errors: [
          {
            code: "plugin.staging_not_found",
            next: "The staged import expired (24 hours) or was confirmed already: prepare it again with plugins.import-npm or plugins.import-git.",
          },
          {
            code: "plugin.upgrade_target_invalid",
            next: "The plugin is not installed on the platform yet (reason not_installed: the review installs it), or the platform cannot move to this version (the details say why).",
          },
        ],
        run: async (input) => ({
          preview: await this.importUpdate.preview(input.stagingId),
          reviewUrl: reviewUrl(input.stagingId),
          next: CONFIRM_ON_WEB,
        }),
        handoff: (input) => ({
          kind: "handoff",
          title: {
            zh: "审阅并确认平台插件更新",
            en: "Review and confirm the platform plugin update",
          },
          target: { type: "link", url: reviewUrl(input.stagingId) },
        }),
      }),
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
          await assertNotOtherOrgs(this.kdb.db, input.itemId, ctx.orgId);
          const p = await this.scope.preview(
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
          const other = await this.otherOrgs(i.itemId, ctx.orgId);
          if (other !== null) return other;
          let hash = "";
          let conflicts: ScopePreview["conflicts"] = [];
          const r = await precheckBy(async () => {
            const p = await this.scope.preview(i.itemId, {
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
            this.names(i.itemId),
            this.scope.preview(i.itemId, {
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
          await assertNotOtherOrgs(this.kdb.db, input.itemId, ctx.orgId);
          const target = {
            scope: input.scope,
            ...(input.orgs !== undefined && { orgs: input.orgs }),
          };
          try {
            return {
              applied: true,
              item: await this.withoutPluginNames(input.itemId, target, () =>
                this.scope.setScope(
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
            message:
              "scopeHash: required when disabling (plugins.scope-preview with disabled: true)",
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
          const other = await this.otherOrgs(i.itemId, ctx.orgId);
          if (other !== null) return other;
          if (!i.disabled) return this.live(i.itemId);
          let hash = "";
          const r = await precheckBy(async () => {
            hash = (await this.scope.preview(i.itemId, { disabled: true })).scopeHash;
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
          const n = await this.names(i.itemId);
          if (!i.disabled) {
            return {
              zh: `在平台上重新启用插件「${n.zh}」`,
              en: `Enable platform plugin "${n.en}" again`,
            };
          }
          const p = await this.scope.preview(i.itemId, { disabled: true });
          return {
            zh: `在平台上停用插件「${n.zh}」：从 ${p.affected.length} 个组织移除`,
            en: `Disable platform plugin "${n.en}": removed from ${p.affected.length} orgs`,
          };
        },
        run: async (input, ctx) => {
          await assertNotOtherOrgs(this.kdb.db, input.itemId, ctx.orgId);
          return {
            item: await this.withoutPluginNames(input.itemId, null, () =>
              this.scope.setDisabled(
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
          const other = await this.otherOrgs(i.itemId, ctx.orgId);
          if (other !== null) return other;
          if (await this.orgOwned(i.itemId)) {
            return { ok: false, code: "catalog.org_owned", message: ORG_OWNED };
          }
          return this.live(i.itemId);
        },
        summary: async (i) => {
          const n = await this.names(i.itemId);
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
          await assertNotOtherOrgs(this.kdb.db, input.itemId, ctx.orgId);
          if (await this.orgOwned(input.itemId)) throw new ToolError(ORG_OWNED);
          return {
            item: await this.scope.setShown(ctx.actorAccountId, input.itemId, input.shownToOthers, {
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
          const other = await this.otherOrgs(i.itemId, ctx.orgId);
          if (other !== null) return other;
          const live = await this.live(i.itemId);
          if (!live.ok) return live;
          return precheckBy(() => this.catalog.assertRemovable(i.itemId));
        },
        summary: async (i) => {
          const { item } = await this.catalog.get(i.itemId);
          const n = localized(item.displayName, item.name);
          return {
            zh: `从平台目录删除插件「${n.zh}」（${item.enabledOrgs} 个组织中已安装的内容保留）`,
            en: `Delete plugin "${n.en}" from the platform catalog (what ${item.enabledOrgs} orgs installed stays)`,
          };
        },
        run: async (input, ctx) => {
          await assertNotOtherOrgs(this.kdb.db, input.itemId, ctx.orgId);
          await this.catalog.remove(ctx.actorAccountId, input.itemId, {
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
          const other = await this.otherOrgs(i.itemId, ctx.orgId);
          if (other !== null) return other;
          return precheckBy(() =>
            this.appearance.apply(
              { platform: true },
              i.itemId,
              { accountId: ctx.actorAccountId },
              true,
            ),
          );
        },
        summary: async (i, ctx) => {
          const [n, r] = await Promise.all([
            this.names(i.itemId),
            this.appearance.apply(
              { platform: true },
              i.itemId,
              { accountId: ctx.actorAccountId },
              true,
            ),
          ]);
          const theme = r.theme && localized(await this.themes.nameOf(r.theme.to), r.theme.to);
          return appearanceSummary("platform", n, r, theme);
        },
        run: async (input, ctx) => {
          await assertNotOtherOrgs(this.kdb.db, input.itemId, ctx.orgId);
          return this.appearance.apply(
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
    ]);
  }
}
