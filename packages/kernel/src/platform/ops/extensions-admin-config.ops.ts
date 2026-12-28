import { z } from "zod";
import {
  AdminExtensionChannelSummaryParams,
  AdminExtensionConfigBody,
  AdminExtensionNamePathParams,
  E2bTemplateApplyParams,
  E2bTemplateInput,
} from "../../admin/extensions.schemas.js";
import type { ChannelConnectionSummaries } from "../../channels/connection-summary.js";
import { ApiError } from "../../errors.js";
import type { ExtensionAdmin } from "../../extensions/admin-view.js";
import type {
  DeploymentConfigView,
  ExtensionDeploymentConfigService,
} from "../../extensions/deployment-config.js";
import type { CapacityOverrides } from "../../extensions/isolated/capacity-overrides.js";
import {
  CapacityParams,
  DeploymentCapacityPatch,
  OrgCapacityParams,
  OrgCapacityPatch,
} from "../../extensions/isolated/capacity-overrides.schemas.js";
import type { PluginGuides, RenderedSetupGuide } from "../../extensions/plugin-guides.js";
import type { LoginSourcesService } from "../../identity/login-sources.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import {
  AdminDirectoryOrgsParams,
  AdminDirectoryOrgsQuery,
} from "../../orgs/directory-sync.schemas.js";
import type { DirectorySyncStates } from "../../orgs/directory-sync-state.js";
import type { E2bTemplateBuilds } from "../../sandbox/e2b-template/builds.js";
import type { E2bTemplateStatus } from "../../sandbox/e2b-template/status.js";
import {
  DeploymentCheckPathParams,
  DeploymentCheckRunBody,
  DeploymentGuidePathParams,
  DeploymentGuidesPathParams,
  DeploymentGuidesQuery,
} from "../../setup/setup-checks.schemas.js";
import type { SetupChecksService } from "../../setup/setup-checks.service.js";
import { defineOperation, type PlatformOperation } from "../operation.js";
import {
  type PersonFieldTarget,
  pathsTouched,
  personFieldParams,
  secretFieldsOf,
} from "../person-fields.js";
import { viaAgent } from "./errors.js";
import { assertExtensionNotOtherOrgs } from "./other-orgs.js";
import { configChanges, flatValues, withPersonInputs } from "./person-inputs.js";
import { localized } from "./summary.js";

/** An extension's name (`:name` of the admin routes), bounded like the org routes' `:extension`. */
export const Name = AdminExtensionNamePathParams.shape.name.max(64);
export const NameInput = z.object({ name: Name }).strict();
export const EXAMPLE = { name: "model-anthropic" };

/** `values` of the deployment config route: field dot path -> value (`null` clears). */
const ConfigValues = AdminExtensionConfigBody.shape.values;

/**
 * The person fields of an extension's deployment config (platform web parity spec §4.1): the
 * secret fields of its form schema, set or not. A secret field the schema walk cannot address (no
 * form schema, a record) is never asked, and a value for it in `values` is refused as web only. A
 * secret set in the startup config (read-only here) is never asked either: naming it in
 * `askPerson` / `clearSecrets`, or giving it in `values`, is refused before the card with the
 * route's `extension.config_readonly`, so the person never types a value the write would refuse.
 */
export function deploymentPersonFields(
  v: DeploymentConfigView,
  named: readonly string[] = [],
  values?: Readonly<Record<string, unknown>>,
): PersonFieldTarget {
  const secrets = v.fields.filter((f) => f.secret);
  const readonly = secrets.filter((f) => f.readonly);
  const ro = new Set(readonly.map((f) => f.path));
  const hit = [
    ...new Set([
      ...named.filter((p) => ro.has(p)),
      ...pathsTouched(
        values,
        readonly.map((f) => f.path),
      ),
    ]),
  ];
  if (hit.length > 0) {
    throw new ApiError(
      "extension.config_readonly",
      `These deployment config fields of extension ${v.plugin} are set in the startup config (file, Nacos or environment) and are read-only here: ${hit.join(", ")}`,
      hit.map((path) => ({ path, source: readonly.find((f) => f.path === path)?.source })),
    );
  }
  const found = secretFieldsOf(v.schema, new Set(secrets.filter((f) => f.set).map((f) => f.path)));
  const fields = found.fields.filter((f) => !ro.has(f.path));
  const asked = new Set(fields.map((f) => f.path));
  const n = localized(v.displayName, v.plugin);
  return {
    target: { zh: `扩展「${n.zh}」的部署配置`, en: `${n.en}: deployment config` },
    fields,
    recordOnly: [
      ...new Set([...found.recordOnly, ...secrets.map((f) => f.path).filter((p) => !asked.has(p))]),
    ],
  };
}

/**
 * What `extensions.platform-config` adds to the config view: the extension's platform setup guides
 * as a short list (id and title, no body), and a next step naming `extensions.platform-guides` when
 * a guide exists and the config needs setting up (invalid, or a required field without a value).
 */
export function configGuides(
  v: DeploymentConfigView,
  guides: readonly Pick<RenderedSetupGuide, "id" | "title">[],
): { guides: { id: string; title: string }[]; next?: string } {
  const list = guides.map((g) => ({ id: g.id, title: g.title }));
  if (list.length === 0 || !needsSetup(v)) return { guides: list };
  return {
    guides: list,
    next: "Required fields are unset or the config is invalid, and the extension ships platform setup guides (guides): read them with extensions.platform-guides, walk the person through their steps, then save the fields with extensions.platform-set-config.",
  };
}

/** The login next step of an identity-source@1 extension (login extensions spec §3). */
export const LOGIN_SOURCE_NEXT =
  "Its sign-in is turned on and its trusted tenants set with login-sources.update.";

/**
 * The `next` of `extensions.platform-config`: the setup guides' step, then, for an extension that
 * provides identity-source@1, where its sign-in is switched on (its switch is not part of its
 * config); absent when neither applies.
 */
export function platformConfigNext(
  setupNext: string | undefined,
  isLoginSource: boolean,
): string | undefined {
  const next = [setupNext, isLoginSource ? LOGIN_SOURCE_NEXT : undefined]
    .filter((s) => s !== undefined)
    .join(" ");
  return next === "" ? undefined : next;
}

/** Whether a deployment config is invalid or leaves a required field without a value. */
function needsSetup(v: DeploymentConfigView): boolean {
  if (!v.valid || v.orgMustConfigure.length > 0) return true;
  const required = (v.schema as { required?: unknown } | null)?.required;
  if (!Array.isArray(required)) return false;
  return v.fields.some(
    (f) => required.includes(f.path) && (f.secret ? f.set !== true : f.source === "unset"),
  );
}

export interface ExtensionsAdminConfigOpsDeps {
  admin: ExtensionAdmin;
  capacityOverrides: CapacityOverrides;
  kdb: KernelDb;
  templateBuilds: E2bTemplateBuilds;
  templateStatus: E2bTemplateStatus;
  deploymentConfigs: ExtensionDeploymentConfigService;
  guides: Pick<PluginGuides, "deploymentGuides">;
  checks: Pick<SetupChecksService, "deploymentStates" | "deploymentRun">;
  loginSources: Pick<LoginSourcesService, "providesIdentitySource">;
  directoryStates: Pick<DirectorySyncStates, "listForPlugin">;
  channelSummaries: Pick<ChannelConnectionSummaries, "forPlugin">;
}

/**
 * Capacity, deployment config, E2B template, channel/directory status, and setup-guide check
 * operations for platform extensions (super admin).
 */
export function buildExtensionsAdminConfigOps(
  deps: ExtensionsAdminConfigOpsDeps,
): PlatformOperation[] {
  const {
    admin,
    capacityOverrides,
    kdb,
    templateBuilds,
    templateStatus,
    deploymentConfigs,
    guides,
    checks,
    loginSources,
    directoryStates,
    channelSummaries,
  } = deps;

  return [
    defineOperation({
      id: "extensions.platform-capacity",
      description: "Read an extension's deployment capacity overrides. Null means it inherits.",
      input: CapacityParams,
      example: EXAMPLE,
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/extensions/:name/capacity"],
      confirm: "read",
      run: async ({ name }) => {
        await admin.assertKnown(name);
        return { overrides: await capacityOverrides.view(name, null) };
      },
    }),
    defineOperation({
      id: "extensions.platform-set-capacity",
      description:
        "Adjust an extension's deployment capacity limits. Omitted fields keep their value and null clears the field. Set mode to dedicated or clear it. Returning from dedicated to auto requires browser authentication.",
      input: CapacityParams.extend(DeploymentCapacityPatch.shape),
      example: { ...EXAMPLE, maxLanesPerGroup: 8 },
      authz: { superAdmin: true },
      mirrors: ["PATCH /api/v1/admin/extensions/:name/capacity"],
      confirm: "platform",
      summary: ({ name }) => ({
        en: `Adjust deployment capacity overrides for ${name}`,
        zh: `调整扩展 ${name} 的部署容量覆盖`,
      }),
      run: async ({ name, ...changes }, ctx) => {
        await admin.assertKnown(name);
        return {
          overrides: await capacityOverrides.patch(name, null, changes, {
            accountId: ctx.actorAccountId,
            auditDetail: viaAgent("extensions.platform-set-capacity", ctx),
          }),
        };
      },
    }),
    defineOperation({
      id: "extensions.platform-org-capacity",
      description: "Read an org's capacity overrides for an extension. Null means it inherits.",
      input: OrgCapacityParams,
      example: { ...EXAMPLE, targetOrgId: "org-id" },
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/extensions/:name/capacity/orgs/:targetOrgId"],
      confirm: "read",
      run: async ({ name, targetOrgId }) => {
        await admin.assertKnown(name);
        return { overrides: await capacityOverrides.view(name, targetOrgId) };
      },
    }),
    defineOperation({
      id: "extensions.platform-set-org-capacity",
      description:
        "Adjust an org's weight and share for an extension. Omitted fields keep their value and null clears the field. Set mode to dedicated or clear it. Returning from dedicated to auto requires browser authentication.",
      input: OrgCapacityParams.extend(OrgCapacityPatch.shape),
      example: { ...EXAMPLE, targetOrgId: "org-id", weight: 2, maxShare: 0.5 },
      authz: { superAdmin: true },
      mirrors: ["PATCH /api/v1/admin/extensions/:name/capacity/orgs/:targetOrgId"],
      confirm: "platform",
      summary: ({ name, targetOrgId }) => ({
        en: `Adjust capacity overrides for ${name} in organization ${targetOrgId}`,
        zh: `调整组织 ${targetOrgId} 中扩展 ${name} 的容量覆盖`,
      }),
      run: async ({ name, targetOrgId, ...changes }, ctx) => {
        await admin.assertKnown(name);
        return {
          overrides: await capacityOverrides.patch(name, targetOrgId, changes, {
            accountId: ctx.actorAccountId,
            auditDetail: viaAgent("extensions.platform-set-org-capacity", ctx),
          }),
        };
      },
    }),
    defineOperation({
      id: "extensions.platform-config",
      description:
        "Read an extension's deployment config (super admin): each field's source (env, file or nacos: read-only here; db: saved here; default; unset), the effective value of non-secret fields, whether each secret field is set (never its value), the form's JSON Schema (secret fields carry x-secret), whether the config is valid and the problems (paths only), the overridable fields every org must fill in itself (orgMustConfigure), and the platform setup guides the extension ships (guides: id and title in locale, the person's language; read them with extensions.platform-guides). next names that operation when a guide exists and the config needs setting up; for an identity-source@1 extension, next also points to login-sources.update.",
      input: NameInput.extend(DeploymentGuidesQuery.shape).strict(),
      example: { name: "slack", locale: "en" },
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/extensions/:name/config"],
      extras: ["locale"],
      confirm: "read",
      errors: [
        {
          code: "extension.not_found",
          next: "Check the extension name with extensions.platform-list.",
        },
      ],
      run: async (input, ctx) => {
        await assertExtensionNotOtherOrgs(kdb.db, input.name, ctx.orgId);
        const [view, guideList, login] = await Promise.all([
          deploymentConfigs.view(input.name),
          guides.deploymentGuides(input.name, { locale: input.locale }),
          loginSources.providesIdentitySource(input.name),
        ]);
        const setup = configGuides(view, guideList);
        const next = platformConfigNext(setup.next, login);
        return { ...view, ...setup, ...(next !== undefined ? { next } : {}) };
      },
    }),
    defineOperation({
      id: "extensions.e2b-template-status",
      description:
        "Read the private E2B sandbox template status, release and latest build for the deployment (super admin).",
      input: E2bTemplateInput,
      example: {},
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/extensions/device-e2b/template"],
      confirm: "read",
      errors: [],
      run: () => templateStatus.get(),
    }),
    defineOperation({
      id: "extensions.e2b-template-build",
      description:
        "Build a private E2B template using the deployment account, or pass the latest awaiting_apply build id to apply it without rebuilding (super admin). A new build can incur charges and automatically sets the template for new devices. Check extensions.e2b-template-status first.",
      input: E2bTemplateInput.extend(E2bTemplateApplyParams.partial().shape),
      example: {},
      authz: { superAdmin: true },
      confirm: "platform",
      mirrors: [
        "POST /api/v1/admin/extensions/device-e2b/template/builds",
        "POST /api/v1/admin/extensions/device-e2b/template/builds/:id/apply",
      ],
      loosens: { id: "Only apply takes a build id. Omit it to request a build." },
      errors: [
        {
          code: "extension.e2b_template_unavailable",
          next: "Refresh extensions.e2b-template-status. Check device-e2b installation, approval and saved platform config. Only apply the latest build awaiting approval.",
        },
      ],
      precheck: async ({ id }) => {
        const status = await templateStatus.get();
        if (
          status.unavailable ||
          (id && (status.state !== "awaiting_apply" || status.latest?.id !== id))
        )
          return {
            ok: false,
            code: "extension.e2b_template_unavailable",
            message: "Refresh the E2B template status and check the deployment config.",
          };
        return { ok: true };
      },
      summary: async ({ id }) =>
        id
          ? {
              zh: "为新设备应用已构建的 E2B 沙箱模板",
              en: "Apply the built E2B sandbox template to new devices",
            }
          : {
              zh: "使用平台账号构建并为新设备应用 E2B 沙箱模板，可能产生费用",
              en: "Build and apply an E2B sandbox template for new devices. The platform account may incur charges.",
            },
      run: async ({ id }, ctx) => {
        const detail = viaAgent("extensions.e2b-template-build", ctx);
        if (id) await templateBuilds.apply(id, ctx.actorAccountId, undefined, detail);
        else await templateBuilds.request(ctx.actorAccountId, undefined, detail);
        return templateStatus.get();
      },
    }),
    defineOperation({
      id: "extensions.platform-set-config",
      description:
        "Save fields of an extension's deployment config (super admin): values maps field dot paths to new values (null clears a non-secret field; a field left out keeps its value). Secret fields are never in values: list them in askPerson and the person types them in a secure input request (on the web); list stored secrets to empty in clearSecrets. Required secrets without a stored value are asked even when not listed. Every replica applies the saved config without a restart. Read the fields first with extensions.platform-config.",
      input: z
        .object({
          name: Name,
          values: ConfigValues.default({}),
          askPerson: personFieldParams.askPerson,
          clearSecrets: personFieldParams.clearSecrets,
        })
        .strict(),
      example: { name: "model-anthropic", values: {}, askPerson: ["apiKey"], clearSecrets: [] },
      authz: { superAdmin: true },
      mirrors: ["PUT /api/v1/admin/extensions/:name/config"],
      // secret record entries are entered on the web page (ruling R1)
      omits: ["secretEntries"],
      extras: ["askPerson", "clearSecrets"],
      loosens: {
        values: "defaults to {} so a call that only asks the person for secrets needs no values",
      },
      confirm: "platform",
      errors: [
        {
          code: "extension.not_found",
          next: "Check the extension name with extensions.platform-list.",
        },
        {
          code: "extension.config_invalid",
          next: "Read the fields and their schema with extensions.platform-config, correct the values (the error's details name the fields), then call again.",
        },
        {
          code: "extension.config_readonly",
          next: "These fields come from the startup config (file, Nacos or environment): only the deployment's config changes them. Leave them out and call again.",
        },
      ],
      personFields: async (i, ctx) => {
        await assertExtensionNotOtherOrgs(kdb.db, i.name, ctx.orgId);
        return deploymentPersonFields(
          await deploymentConfigs.view(i.name),
          [...i.askPerson, ...i.clearSecrets],
          i.values,
        );
      },
      summary: async (i, ctx) => {
        const v = await deploymentConfigs.view(i.name);
        const n = localized(v.displayName, v.plugin);
        const c = configChanges(i, ctx);
        return {
          zh: `保存扩展「${n.zh}」的平台部署配置：${c.zh}`,
          en: `Save the platform deployment config of extension "${n.en}": ${c.en}`,
        };
      },
      run: async (input, ctx) => {
        await assertExtensionNotOtherOrgs(kdb.db, input.name, ctx.orgId);
        const view = await withPersonInputs(
          "extensions.platform-set-config",
          ctx,
          (entered, detail) =>
            deploymentConfigs.put(
              input.name,
              flatValues(input.values, entered, input.clearSecrets),
              ctx.actorAccountId,
              undefined,
              [],
              detail,
            ),
        );
        return {
          config: view,
          next: "Replicas apply it in the background; check the extension's state with extensions.platform-get.",
        };
      },
    }),
    defineOperation({
      id: "extensions.platform-clear-config",
      description:
        "Clear the deployment config saved on the platform for an extension (super admin): every saved field and every stored secret. Fields from the startup config (file, Nacos, environment) stay in effect. The extension reloads from what remains, or waits for configuration when that is missing or invalid.",
      input: NameInput,
      example: EXAMPLE,
      authz: { superAdmin: true },
      mirrors: ["DELETE /api/v1/admin/extensions/:name/config"],
      confirm: "platform",
      rememberable: false,
      errors: [
        {
          code: "extension.not_found",
          next: "Check the extension name with extensions.platform-list.",
        },
      ],
      summary: async (i) => {
        const v = await deploymentConfigs.view(i.name);
        const n = localized(v.displayName, v.plugin);
        return {
          zh: `清除扩展「${n.zh}」保存在平台上的部署配置（含全部密钥；启动配置中的字段保留）`,
          en: `Clear the deployment config of extension "${n.en}" saved on the platform (every secret too; startup config fields stay)`,
        };
      },
      run: async (input, ctx) => {
        await assertExtensionNotOtherOrgs(kdb.db, input.name, ctx.orgId);
        const view = await deploymentConfigs.clear(
          input.name,
          ctx.actorAccountId,
          undefined,
          viaAgent("extensions.platform-clear-config", ctx),
        );
        return { config: view };
      },
    }),
    defineOperation({
      id: "extensions.platform-channel-summary",
      description:
        "Summarize the channel connections of an extension that provides channel@1 across the platform (super admin): how many live connections there are, in how many orgs, and the failing ones (org, connection id and name, last error; at most 20, most recently updated first). Never a connection's config. Each org creates its connections itself (channels.create in that org).",
      input: AdminExtensionChannelSummaryParams.strict(),
      example: { name: "slack" },
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/extensions/:name/channel-connections/summary"],
      confirm: "read",
      run: async (input, ctx) => {
        await assertExtensionNotOtherOrgs(kdb.db, input.name, ctx.orgId);
        await admin.assertKnown(input.name);
        return channelSummaries.forPlugin(input.name);
      },
    }),
    defineOperation({
      id: "extensions.platform-directory-status",
      description:
        "List the orgs where an extension that provides directory@1 is enabled, with their directory sync (super admin), by org name: whether the org follows the platform's config (config.kind platform) or keeps its own copy (own, since when), how many members the directory added (people), when the last run finished, its outcome (synced, partial, removal_blocked, failed, null before any run) and the kernel's reason code with the extension's message (secrets masked). attention: \"1\" keeps the orgs whose last run failed, was partial or was removal_blocked. Read only: a sync adds and removes an org's members, so only that org's admins start one; the super admin cannot. Pass the returned next as params.cursor.",
      input: AdminDirectoryOrgsParams.extend(AdminDirectoryOrgsQuery.shape).strict(),
      example: { name: "slack", attention: "1" },
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/extensions/:name/directory/orgs"],
      confirm: "read",
      run: async (input, ctx) => {
        await assertExtensionNotOtherOrgs(kdb.db, input.name, ctx.orgId);
        await admin.assertKnown(input.name);
        return directoryStates.listForPlugin(input.name, {
          cursor: input.cursor,
          attention: input.attention === "1",
        });
      },
    }),
    defineOperation({
      id: "extensions.platform-guides",
      description:
        "Read an extension's platform setup guides (super admin): the guides it ships for its deployment config (for example a push provider's credentials), rendered with the steps and the checks as check rows (run them with extensions.platform-check). A guide's capability names the extension point it belongs to (null for a guide of the whole extension). Secrets are never in a guide: the person types each one into the deployment config form in the admin console (Plugins → the extension's page), or in the secure input request of extensions.platform-set-config. Empty when the extension ships none.",
      input: DeploymentGuidesPathParams.extend(DeploymentGuidesQuery.shape).strict(),
      example: { name: "push-apns" },
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/extensions/:name/guides"],
      confirm: "read",
      errors: [
        {
          code: "extension.not_found",
          next: "Check the extension name with extensions.platform-list.",
        },
      ],
      run: async (input, ctx) => {
        await assertExtensionNotOtherOrgs(kdb.db, input.name, ctx.orgId);
        return { guides: await guides.deploymentGuides(input.name, input) };
      },
      handoff: (input) => ({
        kind: "handoff",
        title: {
          zh: "在扩展页填写部署配置",
          en: "Fill in the deployment config on the extension's page",
        },
        target: {
          type: "link",
          url: `/admin/plugins/extensions/${encodeURIComponent(input.name)}`,
        },
      }),
    }),
    defineOperation({
      id: "extensions.platform-check-status",
      description:
        "Read the cached state of every check of an extension's platform setup guide, by check id: ok, failing, unknown, running or not_run, with the reason and fix to show the person. Runs nothing; run a check with extensions.platform-check.",
      input: DeploymentGuidePathParams.strict(),
      example: { name: "push-apns", guideId: "apns-key" },
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/extensions/:name/guides/:guideId/checks"],
      confirm: "read",
      errors: [
        {
          code: "extension.not_found",
          next: "Check the extension name with extensions.platform-list.",
        },
        {
          code: "catalog.guide_not_found",
          next: "The extension has no platform setup guide with that id; list them with extensions.platform-guides.",
        },
      ],
      run: async (input, ctx) => {
        await assertExtensionNotOtherOrgs(kdb.db, input.name, ctx.orgId);
        return {
          results: await checks.deploymentStates(ctx.actorAccountId, input.name, input.guideId),
        };
      },
    }),
    defineOperation({
      id: "extensions.platform-check",
      description:
        "Run one check of an extension's platform setup guide against its deployment config and return its state: ok, failing (with a reason and a fix to explain), unknown, or running (try again in a moment). A fresh cached result is returned as is; force reruns it, at most once per 10 seconds per check. A check only reads; run it after the person says they saved the config. The result is shown to you: the kernel redacts exact matches of whole secret values of 8 characters or more, so a well-behaved check never echoes any part of a secret, and you never repeat a value that looks like one.",
      input: DeploymentCheckPathParams.extend(DeploymentCheckRunBody.shape).strict(),
      example: { name: "push-apns", guideId: "apns-key", checkId: "key-works" },
      authz: { superAdmin: true },
      mirrors: ["POST /api/v1/admin/extensions/:name/guides/:guideId/checks/:checkId/run"],
      confirm: "read",
      errors: [
        {
          code: "extension.not_found",
          next: "Check the extension name with extensions.platform-list.",
        },
        {
          code: "catalog.guide_not_found",
          next: "The extension has no platform setup guide with that id; list them with extensions.platform-guides.",
        },
        {
          code: "catalog.check_not_found",
          next: "That check is not in the guide; read the check ids with extensions.platform-check-status.",
        },
        {
          code: "rate_limited",
          next: "This person ran 30 checks in the last minute; wait a minute before running another, and read the cached states with extensions.platform-check-status meanwhile.",
        },
      ],
      run: async (input, ctx) => {
        await assertExtensionNotOtherOrgs(kdb.db, input.name, ctx.orgId);
        const { name, guideId, checkId, ...body } = input;
        return {
          result: await checks.deploymentRun(ctx.actorAccountId, name, guideId, checkId, body),
        };
      },
    }),
  ];
}
