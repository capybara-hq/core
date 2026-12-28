import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import {
  CatalogGitImportBody,
  CatalogNpmImportBody,
  CatalogStagingPathParams,
} from "../../catalog/admin-catalog.schemas.js";
import { AppearanceService } from "../../catalog/appearance.service.js";
import { CatalogService } from "../../catalog/catalog.service.js";
import { CatalogScopeService } from "../../catalog/catalog-scope.service.js";
import { PlatformImportUpdate } from "../../catalog/platform-import-update.js";
import { PluginImport, type PluginReview } from "../../catalog/plugin-import.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { ThemesService } from "../../themes/themes.service.js";
import { FileRefSchema } from "../file-ref.js";
import { defineOperation, type HandoffView } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import {
  appearanceSummary,
  buildCatalogAdminItemOps,
  ORG_OWNED,
} from "./catalog-admin-items.ops.js";
import { viaAgent } from "./errors.js";
import { named } from "./summary.js";

export { appearanceSummary, ORG_OWNED };

const StagingId = CatalogStagingPathParams.shape.stagingId.max(100);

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
      ...buildCatalogAdminItemOps({
        catalog: this.catalog,
        scope: this.scope,
        kdb: this.kdb,
        appearance: this.appearance,
        themes: this.themes,
      }),
    ]);
  }
}
