import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import {
  AdminExtensionOrgCountsQuery,
  EXTENSION_ORG_COUNT_PAGE_SIZE,
} from "../../admin/extensions.schemas.js";
import { type CatalogItemView, CatalogService } from "../../catalog/catalog.service.js";
import { ChannelConnectionSummaries } from "../../channels/connection-summary.js";
import { ApiError } from "../../errors.js";
import { ExtensionAdminOps } from "../../extensions/admin-ops.js";
import { ExtensionAdmin } from "../../extensions/admin-view.js";
import { ExtensionDataPurge } from "../../extensions/data-purge.js";
import { ExtensionDbLogins } from "../../extensions/db-logins.js";
import { ExtensionDeploymentConfigService } from "../../extensions/deployment-config.js";
import { ExtensionInstalls } from "../../extensions/installs.js";
import { CapacityOverrides } from "../../extensions/isolated/capacity-overrides.js";
import type { AdminExtensionView } from "../../extensions/permission-view.js";
import { PluginGuides } from "../../extensions/plugin-guides.js";
import {
  SINGLE_PROVIDER_ENABLED,
  SINGLE_PROVIDER_REQUIRED,
  singleProviderMessage,
} from "../../extensions/single-provider.js";
import { unavailableReason } from "../../extensions/unavailable.js";
import { LoginSourcesService } from "../../identity/login-sources.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { DirectorySyncStates } from "../../orgs/directory-sync-state.js";
import { E2bTemplateBuilds } from "../../sandbox/e2b-template/builds.js";
import { E2bTemplateStatus } from "../../sandbox/e2b-template/status.js";
import { SetupChecksService } from "../../setup/setup-checks.service.js";
import { FileRefSchema } from "../file-ref.js";
import { defineOperation, type PrecheckResult } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import { precheckBy, viaAgent } from "./errors.js";
import {
  buildExtensionsAdminConfigOps,
  configGuides,
  deploymentPersonFields,
  EXAMPLE,
  LOGIN_SOURCE_NEXT,
  NameInput,
  platformConfigNext,
} from "./extensions-admin-config.ops.js";
import { assertExtensionNotOtherOrgs, OTHER_ORG, otherOrgExtensions } from "./other-orgs.js";
import { Cursor, pageOf, startOf } from "./paging.js";
import { localized, named } from "./summary.js";
import { unavailableFields } from "./unavailable.js";

export { configGuides, deploymentPersonFields, LOGIN_SOURCE_NEXT, platformConfigNext };

/** The English name of an extension as next steps name it. */
const enName = (v: AdminExtensionView): string => localized(v.displayName, v.name).en;

/** Why an extension does not run, and the super admin's next step (absent when it runs). */
const why = (v: AdminExtensionView) => {
  if (v.status === "enabled") return {};
  const fields = unavailableFields(unavailableReason(v.status), enName(v), "superAdmin");
  if (v.status !== "conflict" || v.conflict === undefined || v.conflict.providers.length === 0)
    return fields;
  // A conflict names the extensions in the way: disabling them is the whole fix.
  const others = v.conflict.providers.map(
    (p) => `${localized(p.displayName, p.name).en} (${p.name})`,
  );
  return {
    ...fields,
    next: `Only one extension may provide ${v.conflict.extensionPoint}, and ${others.join(", ")} already does. Disable it (extensions.platform-disable, or the deployment switch on its extension page in the admin console's Plugins) and ${enName(v)} loads by itself, no restart.`,
  };
};

/** An extension as `extensions.platform-list` shows it: a compact row. */
const row = (v: AdminExtensionView) => ({
  id: v.name,
  name: enName(v),
  state: v.status,
  ...why(v),
  version: v.version,
  enabledOrgs: v.enabledOrgs,
  required: v.required,
  canonicalItemId: v.canonicalItemId,
  sourceItemIds: v.sourceItemIds,
});

/**
 * One extension as `extensions.platform-get` shows it: the admin console's view (status, replicas,
 * permissions and what changed since the approved revision grant, config validity as a flag) with the
 * reason and next step. Never a config value; the approval's `reviewHash` is left out (approving
 * permissions is done by a person on the web).
 */
const detail = (v: AdminExtensionView) => {
  const { reviewHash: _reviewHash, ...rest } = v;
  return { ...rest, ...why(v) };
};

/** Where a super admin confirms permissions: a person, on the web (spec §6.4). */
const CONFIRM_ON_WEB = "Review and confirm its permissions in the admin console.";

/** An extension waiting for a permission confirmation: a compact row, the keys it adds. */
const pendingExtension = (v: AdminExtensionView) => ({
  id: v.name,
  name: enName(v),
  state: v.status,
  kind: "extension" as const,
  version: v.version,
  permissions: { added: v.added, removed: v.removed, sensitive: v.sensitive },
  next: `${CONFIRM_ON_WEB} (Plugins → ${enName(v)} → its extension page)`,
});

/** A catalog plugin waiting for a permission confirmation: a compact row. */
const pendingPlugin = (i: CatalogItemView) => ({
  id: i.id,
  name: i.name,
  state: "pending",
  kind: "plugin" as const,
  version: i.latestVersion,
  owner: i.owner.kind === "org" ? i.owner.name : "platform",
  next: `${CONFIRM_ON_WEB} (plugins, pending tab)`,
});

/**
 * The super admin's extension operations of the `Platform` tool (spec §14.2 "admin console",
 * §14.5 item 1): the deployment's extensions (list, read), enable, disable and uninstall, and
 * storing an uploaded package (its review). Installing a package and approving permissions stay on
 * the web: a person reviews the permissions there. The deployment config is read (secrets as set or not) and written here, its
 * secrets entered by the person in a secure input request (platform web parity spec §4).
 */
@Injectable()
export class ExtensionsAdminOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(ExtensionAdmin) private readonly admin: ExtensionAdmin,
    @Inject(CapacityOverrides) private readonly capacityOverrides: CapacityOverrides,
    @Inject(ExtensionAdminOps) private readonly ops: ExtensionAdminOps,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(E2bTemplateBuilds) private readonly templateBuilds: E2bTemplateBuilds,
    @Inject(E2bTemplateStatus) private readonly templateStatus: E2bTemplateStatus,
    @Inject(ExtensionDeploymentConfigService)
    private readonly deploymentConfigs: ExtensionDeploymentConfigService,
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    @Inject(PluginGuides) private readonly guides: Pick<PluginGuides, "deploymentGuides">,
    @Inject(SetupChecksService)
    private readonly checks: Pick<SetupChecksService, "deploymentStates" | "deploymentRun">,
    @Inject(LoginSourcesService)
    private readonly loginSources: Pick<LoginSourcesService, "providesIdentitySource">,
    @Inject(ExtensionDbLogins) private readonly dbLogins: Pick<ExtensionDbLogins, "retry">,
    @Inject(ExtensionDataPurge)
    private readonly dataPurge: Pick<ExtensionDataPurge, "preflight" | "dataKept">,
    @Inject(DirectorySyncStates)
    private readonly directoryStates: Pick<DirectorySyncStates, "listForPlugin">,
    @Inject(ChannelConnectionSummaries)
    private readonly channelSummaries: Pick<ChannelConnectionSummaries, "forPlugin">,
  ) {}

  /** The view of `name` for a precheck, or the refusal (unknown, startup-declared). */
  private async viewFor(
    name: string,
    orgId: string,
  ): Promise<{ ok: true; view: AdminExtensionView } | Exclude<PrecheckResult, { ok: true }>> {
    if ((await otherOrgExtensions(this.kdb.db, orgId, [name])).has(name)) {
      return { ok: false, code: "extension.not_found", message: OTHER_ORG };
    }
    let view: AdminExtensionView | undefined;
    const r = await precheckBy(async () => {
      view = await this.admin.get(name, { allowUnreadable: true });
    });
    if (!r.ok) return r;
    const v = view as AdminExtensionView;
    if (v.source === "config") {
      return {
        ok: false,
        code: "extension.config_declared",
        message: `Extension ${name} is declared in the startup config`,
      };
    }
    return { ok: true, view: v };
  }

  /** An extension's label for a card; its name when it has no view (uninstalled, data kept). */
  private async labelOf(name: string): Promise<{ zh: string; en: string }> {
    try {
      const v = await this.admin.get(name, { allowUnreadable: true });
      return localized(v.displayName, v.name);
    } catch (err) {
      if (err instanceof ApiError && err.code === "extension.not_found") {
        return { zh: name, en: name };
      }
      throw err;
    }
  }

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "extensions.platform-list",
        description:
          "List the extensions on the platform (super admin), one compact row each: the deployment status (enabled, disabled, pending_approval, pending_config, pending_migration, converging, failed, dependency, conflict), why one does not run (reason) and your next step (next), its version, how many orgs have it on and whether it is required. Extensions only other orgs' own plugins bring are counted (otherOrgExtensions), never listed. Details come from extensions.platform-get. Pass the returned next as params.cursor.",
        input: z.object({ cursor: Cursor.optional() }).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/extensions"],
        extras: ["cursor"],
        confirm: "read",
        run: async (input, ctx) => {
          const theirs = await otherOrgExtensions(this.kdb.db, ctx.orgId);
          const all = (await this.admin.list()).filter((v) => !theirs.has(v.name));
          const page = pageOf(all, startOf(input.cursor), EXTENSION_ORG_COUNT_PAGE_SIZE);
          const counts = new Map(
            (await this.admin.orgCounts(page.items.map((v) => v.name))).map((v) => [v.name, v]),
          );
          return {
            ...page,
            items: page.items.map((v) => row({ ...v, ...counts.get(v.name) })),
            otherOrgExtensions: theirs.size,
            drainSeconds: this.config.get().extensionHost.drainSeconds,
          };
        },
      }),
      defineOperation({
        id: "extensions.org-counts",
        description:
          "Count the organizations where each of up to 20 platform extensions is enabled or needs configuration (super admin). Pass comma-separated extension names.",
        input: AdminExtensionOrgCountsQuery,
        example: { names: "model-openai,device-local" },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/extensions/counts/orgs"],
        confirm: "read",
        run: async (input, ctx) => {
          const theirs = await otherOrgExtensions(this.kdb.db, ctx.orgId);
          const names = input.names.split(",").filter((name) => !theirs.has(name));
          return { counts: await this.admin.orgCounts(names) };
        },
      }),
      defineOperation({
        id: "extensions.pending-permissions",
        description:
          "List what waits for a super admin to confirm extension permissions (super admin): extensions whose permissions changed since they were approved (state pending_approval, with the permission keys added and removed and whether they are sensitive) and catalog plugins waiting for a confirmation. State and permission keys only, never config values. Other orgs' own plugins are only counted (otherOrgItems, otherOrgExtensions). Confirming is done by you in the admin console. Pages by 50: pass the returned next as params.cursor.",
        input: z.object({ cursor: Cursor.optional() }).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: [],
        confirm: "read",
        run: async (input, ctx) => {
          const [all, items, theirs] = await Promise.all([
            this.admin.list(),
            this.catalog.list({ pending: true }),
            otherOrgExtensions(this.kdb.db, ctx.orgId),
          ]);
          const waiting = all.filter((v) => v.status === "pending_approval");
          const exts = waiting.filter((v) => !theirs.has(v.name));
          const ours = items.filter(
            (i) => i.owner.kind === "platform" || i.owner.orgId === ctx.orgId,
          );
          return {
            ...pageOf(
              [...exts.map(pendingExtension), ...ours.map(pendingPlugin)],
              startOf(input.cursor),
              50,
            ),
            otherOrgItems: items.length - ours.length,
            otherOrgExtensions: waiting.length - exts.length,
          };
        },
        handoff: (_i, result) => {
          const r = result as {
            items?: { kind?: unknown; id?: unknown }[];
            total?: unknown;
          } | null;
          const rows = r?.items;
          if (rows === undefined || rows.length === 0) return null;
          // the one extension's tab only when the whole waiting set is that extension
          const onlyExtension =
            r?.total === 1 && rows.length === 1 && rows[0]?.kind === "extension";
          const id = rows[0]?.id;
          return {
            kind: "handoff",
            title: {
              zh: "审阅待确认的权限",
              en: "Review the permissions waiting for confirmation",
            },
            target: {
              type: "link",
              url:
                onlyExtension && typeof id === "string"
                  ? `/admin/plugins/extensions/${encodeURIComponent(id)}`
                  : "/admin/plugins/pending",
            },
          };
        },
      }),
      defineOperation({
        id: "extensions.upload-package",
        description:
          "Store an extension package in the deployment's package store (super admin): a .tgz extension package of this conversation, e.g. one you packed in the sandbox and delivered with Deliver, passed as file: { fileId }; at most the deployment's package limit. Returns its review: name, version, sha256, the permissions it asks for and those added or removed against the approved ones, migration warnings. Nothing is installed or run. No web page shows a stored package: the person installs the stored package with the super admin API (`POST /api/v1/admin/extensions/:name/install` with `{ sha256 }` from the review), or with the capybara CLI (`capybara extensions install <file.tgz>`, which shows the permission review and asks them to confirm) after downloading the .tgz from this conversation.",
        input: z.object({ file: FileRefSchema }).strict(),
        example: { file: { fileId: "0b9f2c4e-1d3a-4c55-9e0a-7a2f6d1c8b11" } },
        authz: { superAdmin: true },
        mirrors: ["POST /api/v1/admin/extensions/packages/file"],
        // the route's raw body
        extras: ["file"],
        confirm: "platform",
        errors: [
          {
            code: "extension.package_invalid",
            next: "The package is not a valid extension package (the details list each problem); fix it, pack and deliver it again.",
          },
          {
            code: "extension.package_too_large",
            next: "The package is over the deployment's package limit; make it smaller.",
          },
          {
            code: "extension.config_declared",
            next: "An extension of this name is declared in the startup config; tell the person, who removes it there first.",
          },
          {
            code: "extension.name_conflict",
            next: "An extension of this name is installed from another npm package; check the package name.",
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
            zh: `把扩展包「${f}」存入平台的包存储（尚未安装）`,
            en: `Store the extension package "${f}" in the platform's package store (nothing is installed yet)`,
          };
        },
        run: async (_input, ctx) => {
          const f = ctx.file;
          if (f === undefined) throw new Error("extensions.upload-package: the file is missing");
          const r = await this.installs.ingestFile(ctx.actorAccountId, f.bytes, {
            auditDetail: viaAgent("extensions.upload-package", ctx),
          });
          return {
            review: {
              name: r.name,
              version: r.version,
              sha256: r.sha256,
              permissions: r.permissions,
              addedPermissions: r.added,
              removedPermissions: r.removed,
              warnings: r.warnings,
            },
            next: `Nothing is installed yet; the web has no page for a stored package. Tell the person to install it with the super admin API: POST /api/v1/admin/extensions/${r.name}/install with { "sha256": "${r.sha256}" }; or with \`capybara extensions install <file.tgz>\` (it shows the permission review and asks for confirmation) after downloading the .tgz from this conversation.`,
          };
        },
        noHandoff:
          "No web page shows a stored package; the person installs it and confirms its permissions with the super admin API or the capybara CLI.",
      }),
      defineOperation({
        id: "extensions.platform-get",
        description:
          "Read one extension on the platform (super admin): status with the reason and your next step, each replica's last report, its permissions and what changed since they were approved, whether its deployment config is valid (never the values), scope and how many orgs have it on, and its database login (dbLogin: desired, state, cause). An uninstalled extension whose data is kept returns installed: false with its dbLogin (a data deletion in progress included).",
        input: NameInput,
        example: EXAMPLE,
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/extensions/:name"],
        confirm: "read",
        errors: [
          {
            code: "extension.not_found",
            next: "Check the extension name with extensions.platform-list.",
          },
          {
            code: "extension.package_unavailable",
            next: "Its package cannot be read on the platform; the admin console shows why, where it can be reinstalled.",
          },
        ],
        run: async (input, ctx) => {
          await assertExtensionNotOtherOrgs(this.kdb.db, input.name, ctx.orgId);
          try {
            return detail(await this.admin.get(input.name));
          } catch (err) {
            if (!(err instanceof ApiError && err.code === "extension.not_found")) throw err;
            // uninstalled, its data kept
            const [kept] = await this.dataPurge.dataKept(input.name);
            if (kept === undefined) throw err;
            return {
              name: kept.name,
              installed: false,
              dbLogin: kept.dbLogin,
              next:
                kept.dbLogin.desired === "purged"
                  ? "Its data is being deleted in the background."
                  : "Its data is kept; reinstalling picks it up. Deleting it is confirmed by a person on the web (extensions.delete-data).",
            };
          }
        },
      }),
      defineOperation({
        id: "extensions.platform-enable",
        description:
          "Enable an installed extension on the platform (super admin): every replica loads it, without a restart. It runs once its permissions are approved (on the web) and its deployment config is valid (extensions.platform-config, extensions.platform-set-config); orgs then switch it on themselves.",
        input: NameInput,
        example: EXAMPLE,
        authz: { superAdmin: true },
        mirrors: ["POST /api/v1/admin/extensions/:name/enable"],
        confirm: "platform",
        errors: [
          {
            code: "extension.not_found",
            next: "Check the extension name with extensions.platform-list.",
          },
          {
            code: "extension.config_declared",
            next: "This extension is declared in the startup config (extensions list): the deployment's config changes it, then a restart.",
          },
          {
            code: "extension.single_provider_enabled",
            next: "Only one extension may provide this extension point and another one is enabled: disable that one first (extensions.platform-disable, named in the error's details), then enable this one.",
          },
          {
            code: "extension.single_provider_required",
            next: "A required plugin of this deployment provides this extension point; it cannot be disabled, so this extension cannot replace it. Tell the user; there is nothing to retry.",
          },
          {
            code: "extension.admission_refused",
            next: "This extension revision failed trust admission (missing official publisher proof, integrity mismatch, or invalid bootstrap pin). Import a verified release from the owning marketplace instead.",
          },
        ],
        precheck: async (i, ctx) => {
          const r = await this.viewFor(i.name, ctx.orgId);
          if (!r.ok) return r;
          const block = r.view.enableBlocked;
          return block === undefined
            ? { ok: true }
            : {
                ok: false,
                code: block.required === true ? SINGLE_PROVIDER_REQUIRED : SINGLE_PROVIDER_ENABLED,
                message: singleProviderMessage(block, r.view.name, r.view.displayName),
              };
        },
        summary: async (i) => {
          const v = await this.admin.get(i.name, { allowUnreadable: true });
          const n = localized(v.displayName, v.name);
          return {
            zh: `在平台上启用扩展「${n.zh}」${v.version}`,
            en: `Enable extension "${n.en}" ${v.version} on the platform`,
          };
        },
        run: async (input, ctx) => {
          await assertExtensionNotOtherOrgs(this.kdb.db, input.name, ctx.orgId);
          const v = await this.ops.enable(
            input.name,
            ctx.actorAccountId,
            undefined,
            undefined,
            viaAgent("extensions.platform-enable", ctx),
          );
          return {
            extension: row(v),
            next: "Replicas load it in the background; check its state with extensions.platform-get.",
          };
        },
        handoff: (input, result) => {
          const state = (result as { extension?: { state?: unknown } } | null)?.extension?.state;
          if (state !== "pending_approval") return null;
          return {
            kind: "handoff",
            title: {
              zh: "审阅并确认扩展的权限",
              en: "Review and confirm the extension's permissions",
            },
            target: {
              type: "link",
              url: `/admin/plugins/extensions/${encodeURIComponent(input.name)}`,
            },
          };
        },
      }),
      defineOperation({
        id: "extensions.platform-disable",
        description:
          "Disable an extension on the platform (super admin): every replica unloads it after draining in-flight calls, and extensions that require it unload too. The orgs' switches are kept; it is unavailable in every org until enabled again.",
        input: NameInput,
        example: EXAMPLE,
        authz: { superAdmin: true },
        mirrors: ["POST /api/v1/admin/extensions/:name/disable"],
        confirm: "platform",
        errors: [
          {
            code: "extension.not_found",
            next: "Check the extension name with extensions.platform-list.",
          },
          {
            code: "extension.config_declared",
            next: "This extension is declared in the startup config (extensions list): the deployment's config changes it, then a restart.",
          },
          {
            code: "extension.required",
            next: "A required extension shipped with the platform cannot be disabled or uninstalled.",
          },
        ],
        precheck: async (i, ctx) => {
          const r = await this.viewFor(i.name, ctx.orgId);
          if (!r.ok) return r;
          return r.view.required
            ? { ok: false, code: "extension.required", message: `Extension ${i.name} is required` }
            : { ok: true };
        },
        summary: async (i) => {
          const v = await this.admin.get(i.name, { allowUnreadable: true });
          const n = localized(v.displayName, v.name);
          const s = this.config.get().extensionHost.drainSeconds;
          return {
            zh: `在平台上停用扩展「${n.zh}」：${v.enabledOrgs} 个组织中不再可用（在途调用最多等待 ${s} 秒）`,
            en: `Disable extension "${n.en}" on the platform: unavailable in the ${v.enabledOrgs} orgs that have it on (in-flight calls drain up to ${s}s)`,
          };
        },
        run: async (input, ctx) => {
          await assertExtensionNotOtherOrgs(this.kdb.db, input.name, ctx.orgId);
          const v = await this.ops.disable(
            input.name,
            ctx.actorAccountId,
            undefined,
            undefined,
            viaAgent("extensions.platform-disable", ctx),
          );
          return { extension: row(v) };
        },
      }),
      defineOperation({
        id: "extensions.uninstall",
        description:
          "Uninstall a disabled extension from the platform (super admin; disable it first with extensions.platform-disable). Its data, secrets, org configs and approved permissions are kept, so reinstalling picks them up.",
        input: NameInput,
        example: EXAMPLE,
        authz: { superAdmin: true },
        mirrors: ["DELETE /api/v1/admin/extensions/:name"],
        confirm: "platform",
        errors: [
          {
            code: "extension.not_found",
            next: "Check the extension name with extensions.platform-list.",
          },
          {
            code: "extension.config_declared",
            next: "This extension is declared in the startup config (extensions list): the deployment's config changes it, then a restart.",
          },
          {
            code: "extension.required",
            next: "A required extension shipped with the platform cannot be disabled or uninstalled.",
          },
          {
            code: "extension.not_disabled",
            next: "Disable it first with extensions.platform-disable, then uninstall.",
          },
        ],
        precheck: async (i, ctx) => {
          const r = await this.viewFor(i.name, ctx.orgId);
          if (!r.ok) return r;
          if (r.view.required) {
            return {
              ok: false,
              code: "extension.required",
              message: `Extension ${i.name} is required`,
            };
          }
          if (r.view.desired?.state !== "disabled") {
            return {
              ok: false,
              code: "extension.not_disabled",
              message: `Extension ${i.name} is enabled; disable it before uninstalling`,
            };
          }
          return { ok: true };
        },
        summary: async (i) => {
          const v = await this.admin.get(i.name, { allowUnreadable: true });
          const n = localized(v.displayName, v.name);
          return {
            zh: `从平台卸载扩展「${n.zh}」${v.version}（数据与配置保留）`,
            en: `Uninstall extension "${n.en}" ${v.version} from the platform (its data and config are kept)`,
          };
        },
        run: async (input, ctx) => {
          await assertExtensionNotOtherOrgs(this.kdb.db, input.name, ctx.orgId);
          await this.ops.uninstall(
            input.name,
            ctx.actorAccountId,
            undefined,
            undefined,
            viaAgent("extensions.uninstall", ctx),
          );
          return { uninstalled: input.name };
        },
      }),
      defineOperation({
        id: "extensions.retry-db-login",
        description:
          "Retry the provisioning of an extension's dedicated database login (super admin): the worker reconciles the login again, e.g. after its cause was fixed. The extension stays off while its login is not ready; extensions.platform-get shows the login state (dbLogin) and its cause.",
        input: NameInput,
        example: EXAMPLE,
        authz: { superAdmin: true },
        mirrors: ["POST /api/v1/admin/extensions/:name/db-login/retry"],
        confirm: "platform",
        errors: [
          {
            code: "extension.db_login_not_found",
            next: "The extension has no database login yet (it gets one once its permissions are approved); check the name with extensions.platform-list.",
          },
        ],
        summary: async (i) => {
          const n = await this.labelOf(i.name);
          return {
            zh: `重试扩展「${n.zh}」的数据库登录`,
            en: `Retry the database login of extension "${n.en}"`,
          };
        },
        run: async (input, ctx) => {
          await assertExtensionNotOtherOrgs(this.kdb.db, input.name, ctx.orgId);
          const r = await this.dbLogins.retry(
            input.name,
            ctx.actorAccountId,
            undefined,
            viaAgent("extensions.retry-db-login", ctx),
          );
          return {
            ...r,
            next: "The worker reconciles the login in the background; check its state with extensions.platform-get.",
          };
        },
      }),
      defineOperation({
        id: "extensions.delete-data",
        description:
          "Check whether an extension's data can be deleted (super admin) and open its page in the admin console, where a person confirms uninstalling it and permanently deleting its data: its database schema and login. blockers lists what must go first: declared in the startup config, required, or each catalog plugin (any owner) that still ships it; the person deletes those plugins through their own delete flow, this never deletes a plugin. Only a person confirms the deletion on the web; this never deletes anything.",
        input: NameInput,
        example: EXAMPLE,
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/extensions/:name/delete-data"],
        confirm: "read",
        personOnly: true,
        errors: [
          {
            code: "extension.not_found",
            next: "Check the extension name with extensions.platform-list.",
          },
        ],
        run: async (input, ctx) => {
          await assertExtensionNotOtherOrgs(this.kdb.db, input.name, ctx.orgId);
          const pre = await this.dataPurge.preflight(input.name);
          return {
            name: input.name,
            ...pre,
            next:
              pre.blockers.length > 0
                ? "Nothing was deleted. The page lists what must go first; the person removes it, then confirms there."
                : "Nothing was deleted. The person reviews and confirms on the extension's page.",
          };
        },
        handoff: (input) => ({
          kind: "handoff",
          title: {
            zh: "确认卸载扩展并删除其数据",
            en: "Confirm uninstalling the extension and deleting its data",
          },
          target: {
            type: "link",
            url: `/admin/plugins/extensions/${encodeURIComponent(input.name)}?deleteData=1`,
          },
        }),
      }),
      ...buildExtensionsAdminConfigOps({
        admin: this.admin,
        capacityOverrides: this.capacityOverrides,
        kdb: this.kdb,
        templateBuilds: this.templateBuilds,
        templateStatus: this.templateStatus,
        deploymentConfigs: this.deploymentConfigs,
        guides: this.guides,
        checks: this.checks,
        loginSources: this.loginSources,
        directoryStates: this.directoryStates,
        channelSummaries: this.channelSummaries,
      }),
    ]);
  }
}
