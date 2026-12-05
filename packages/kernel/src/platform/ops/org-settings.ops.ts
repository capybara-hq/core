import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import {
  OrgSecurityPatchSchema,
  OrgSecurityQuerySchema,
  OrgSecuritySettingsService,
} from "../../orgs/security-settings.service.js";
import { OrgSettingsPatchSchema, OrgSettingsService } from "../../orgs/settings.service.js";
import { ThemesService } from "../../themes/themes.service.js";
import { defineOperation } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import { precheckBy, viaAgent } from "./errors.js";
import { retentionHandoff, retentionResult } from "./retention.js";
import { roleOf } from "./role.js";

const PLATFORM_TOOL_NOTE: Record<string, string> = {
  off: "The Platform tool is now off for this org: from the next call on, no Platform operation is available, including this one. An org admin can switch it back on in the organization settings on the web.",
  "read-only":
    "The Platform tool is now read-only for this org: from the next call on, writes are unavailable and only reads run. An org admin can change it in the organization settings on the web.",
};

const show = (v: unknown): string => (v === null ? "default" : JSON.stringify(v));

/**
 * Org settings operations of the `Platform` tool (spec §14): read the settings every member sees,
 * and change them (org admins). The `platformTool` setting is included. A write that turns it
 * off or to read-only is allowed once the person confirms it, and it applies to later calls: the
 * tool reads the setting on every call, so the current run is cut off from the next call on. The
 * result and the card say so.
 */
@Injectable()
export class OrgSettingsOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(OrgSettingsService) private readonly settings: OrgSettingsService,
    @Inject(ThemesService) private readonly themes: ThemesService,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(OrgSecuritySettingsService) private readonly security: OrgSecuritySettingsService,
  ) {}

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "org-security.get",
        description:
          "Read organization security ceilings and a page of canonical tool policies (items), by tool key. Paged by page number: page (1-based) and size (20, 50 or 100); the answer has items, page, size and total.",
        input: OrgSecurityQuerySchema,
        example: { page: 1, size: 50 },
        authz: { orgAction: "org.update" },
        mirrors: ["GET /api/v1/orgs/:orgId/settings/security"],
        confirm: "read",
        run: (input, ctx) => this.security.view(ctx.orgId, input),
      }),
      defineOperation({
        id: "org-security.update",
        description:
          "Narrow organization tool policy, unattended Git push denials, allowed permission profiles or project reach. Use the revision from org-security.get. Widen in the organization security settings on the web.",
        input: OrgSecurityPatchSchema,
        example: {
          expectedRevision: "0".repeat(64),
          tools: [{ toolKey: "Bash", policy: "ask", unattendedPolicy: "deny" }],
        },
        authz: { orgAction: "org.update" },
        mirrors: ["PATCH /api/v1/orgs/:orgId/settings/security"],
        confirm: "org",
        summary: (input) => {
          const count = (input.tools?.length ?? 0) + (input.gitPush?.length ?? 0);
          return {
            en: `Update organization security settings (${count} tool and Git rules)`,
            zh: `修改组织安全设置（${count} 条工具及 Git 规则）`,
          };
        },
        errors: [
          {
            code: "org.security_revision_conflict",
            next: "Run org-security.get again to get the latest revision.",
          },
          {
            code: "org.security_widening_not_allowed",
            next: "Ask an organization admin to open /settings/security on the web.",
          },
          {
            code: "org.security_confirmation_required",
            next: "Ask an organization admin to review the affected agents at /settings/security on the web.",
          },
        ],
        run: async (input, ctx) => {
          try {
            return {
              applied: true,
              ...(await this.security.update(ctx.orgId, input, ctx.actorAccountId, {
                onlyNarrows: true,
                auditDetail: viaAgent("org-security.update", ctx),
              })),
            };
          } catch (error) {
            if (
              error instanceof ApiError &&
              (error.code === "org.security_widening_not_allowed" ||
                error.code === "org.security_confirmation_required")
            )
              return { applied: false, code: error.code, message: error.message };
            throw error;
          }
        },
        handoff: (_input, result) =>
          (result as { applied?: boolean })?.applied === false
            ? {
                kind: "handoff",
                title: { en: "Review organization security", zh: "检查组织安全设置" },
                target: { type: "link", url: "/settings/security" },
              }
            : null,
      }),
      defineOperation({
        id: "org-settings.get",
        description:
          "Read this org's settings: toolSearch, locale, allowedProfiles and projectReach (edit these with org-security.update), platformTool (on, read-only or off), outsideSandbox (allowed or off: whether the org's devices may be granted running a call outside their sandbox; absent follows the deployment, and the org may never exceed it), deviceNetwork (the org's device sandbox network: default, the network a device gets when its owner chooses none, and ceiling, the widest a device may choose, each open or allowlist and absent following the platform; base platform or none; extraHosts the org adds; excludedHosts platform hosts it drops; open means any public host, while loopback, private and cloud metadata addresses stay closed), wakeOnBackgroundTask (absent means it follows the deployment), theme (the org's default theme id, null or absent following the platform, and personal: allowed or locked), navigation (pluginPages: per plugin page contribution key <extension>/<contribution>, the section primary or more an org admin chose; at most 3 primary; absent means every page follows its own suggestion), uiArrangement (per list slot, the extension contributions the org hides and their order; per single slot, the contribution that replaces the built-in as use, null for the built-in; a slot not listed follows the platform), the deployment's outside-sandbox switch (outsideSandbox) and device network (deviceNetwork: its default and ceiling, its allowlist, orgHosts: extend lets the org go beyond the allowlist, within makes it the hosts' ceiling, and off for the platform kill switch), effectiveNetwork (the mode and hosts the org's devices really get), externalSharing (on or off, absent meaning off: whether members may share conversation files through public links; the deployment's externalSharing must be allow too) with the deployment's externalSharing and shareMaxExpiryDays, promptSuggestions (on or off, absent meaning on: whether the composer suggests the person's next message after a completed run; the deployment's promptSuggestions must be on too) with the deployment's promptSuggestions, the sandbox cpu / memory limits in effect, and fileLibraryBytes (the org-wide storage total for org admins).",
        input: z.object({}).strict(),
        example: {},
        authz: { orgAction: "org.read" },
        mirrors: ["GET /api/v1/orgs/:orgId/settings"],
        confirm: "read",
        run: async (_input, ctx) => {
          const role = await roleOf(this.db.db, ctx.orgId, ctx.actorAccountId);
          return this.settings.view(ctx.orgId, role);
        },
      }),
      defineOperation({
        id: "org-settings.update",
        description:
          "Change this org's settings (org admins). Give only the settings to change; null clears outsideSandbox, deviceNetwork or wakeOnBackgroundTask so they follow the deployment again (refused when the deployment value is wider than what this tool may set). outsideSandbox (allowed or off; the platform must allow it) and deviceNetwork ({ default?, ceiling?: open | allowlist, base?: platform | none, extraHosts?, excludedHosts? }, replaced whole, so send the stored fields you keep; neither default nor ceiling may be open where the platform's ceiling is allowlist, and the default may not be above the ceiling) may only narrow the org's devices here: allowing outside-sandbox runs where the org has them off, opening the default or the ceiling, adding an extra host, dropping an exclusion or moving base from none to platform is refused and needs a person in the organization settings on the web. theme: { id, personal } sets the org's default theme (a theme id from themes.list, or null to follow the platform) and whether members may pick their own (allowed) or not (locked); null clears it. uiArrangement: { <slot>: { hidden, order } } (a list slot) or { <slot>: { use } } (a single slot: shell.brand, conversation.empty, conversation.composer.frame) replaces that slot's entry, where hidden, order and use name contribution keys <extension>/<contribution> (hidden ones are not listed in the web UI but their pages still open by URL; use null is the built-in); null for a slot makes it follow the platform again; platform.page is refused. navigation: { pluginPages: [{ contribution: <extension>/<contribution>, section: primary or more }] } replaces where the org's plugin pages sit in the navigation (at most 3 primary, so send the whole list you keep); null clears it. channelsMemberConnect (on or off; null clears it, on: whether members may connect channels to agents they own) may only be turned off through this tool; turning it on needs a person in the organization settings on the web. externalSharing (on or off; null clears it, off) may only be turned off through this tool: turning it on needs a person in the organization settings on the web, and the platform must allow it. promptSuggestions (on or off; null clears it, absent meaning on: whether the composer suggests the person's next message after a completed run; the deployment's promptSuggestions must be on too) may be set either way through this tool. compaction ({ enabled?, threshold? (0.5 to 0.95), keepRecentTurns? (0 to 20), reserveTokens? (0 to 50000), maxOutputTokens? (1024 to 32000), idleEnabled? (compact idle conversations in the background: after idleDelayMinutes with a compaction model, else before a cache of 30 minutes or more expires), idleMinTokensFloor? (50000 to 2000000), idleMinWindowRatio? (0.1 to 0.9), idleDelayMinutes? (5 to 1440; minutes after a run before an idle compaction when a compaction model is set) }: the org's conversation compaction overrides, merged into the stored fields; null clears the override so the org follows the platform) may be set either way. promptCache ({ longTtl }: true or false; whether requests use the model's prompt cache tier of at least 30 minutes, such as 1 hour, where cache writes cost more; null clears it so the org follows the platform) may be set either way. modelBudgets replaces the org and memberDefault monthly policies within platform ceilings. Each accepts tokens and spend ({ amount: decimal string, currency: ISO code }); null restores inheritance. memberRunConcurrency sets concurrent runs per member (zero disables the member cap; null follows the platform). Setting platformTool to off or read-only takes effect from the next call and cuts this Platform tool off in the org; an org admin switches it back on in the web settings. Retention accepts partial nullable day counts for conversations, audit and usage. Shortening requires a person to confirm in web settings before future sweeps remove eligible data.",
        input: OrgSettingsPatchSchema.omit({ confirmRetentionShortening: true }).refine(
          (i) => Object.values(i).some((v) => v !== undefined),
          {
            message: "give at least one setting",
          },
        ),
        example: { toolSearch: "on" },
        authz: { orgAction: "org.update" },
        mirrors: ["PATCH /api/v1/orgs/:orgId/settings"],
        omits: ["confirmRetentionShortening"],
        confirm: "org",
        errors: [
          {
            code: "retention.confirmation_required",
            next: "Open the settings handoff to review the effect on the next sweep.",
          },
          {
            code: "org.sandbox_egress_not_allowed",
            next: "Through this tool the org's device network hosts may only be narrowed: it may drop extra hosts, exclude platform hosts or move base to none, but never add an extra host or drop an exclusion. To widen them, ask an org admin to change them in the organization settings on the web. When the platform limits hosts to its allowlist (deployment.deviceNetwork.orgHosts within), a host outside it needs a super admin.",
          },
          {
            code: "org.network_not_allowed",
            next: "The org's device network default and ceiling may not be open where the platform's ceiling is allowlist (org-settings.get shows deployment.deviceNetwork), and through this tool they may only be narrowed to allowlist, never opened; to open them, ask an org admin in the organization settings on the web, and a super admin when the platform limits them.",
          },
          {
            code: "org.outside_sandbox_not_allowed",
            next: "Through this tool running outside the sandbox (outsideSandbox) may only be turned off, never allowed (the platform may turn it off too; org-settings.get shows both); to allow it, ask an org admin to change it in the organization settings on the web.",
          },
          {
            code: "org.member_channels_not_allowed",
            next: "Through this tool members' channel connections may only be turned off; to turn them on, ask an org admin to change it in the organization settings on the web.",
          },
          {
            code: "org.external_sharing_not_allowed",
            next: "Through this tool external sharing may only be turned off; to turn it on, ask an org admin to change it in the organization settings on the web. When the platform denies external sharing (org-settings.get shows deployment.externalSharing), a super admin must allow it first.",
          },
          {
            code: "org_settings.nav_primary_limit",
            next: "At most 3 plugin pages can be in the primary navigation: move one to more, or drop it from the list, and send the whole navigation.pluginPages again.",
          },
          {
            code: "theme.not_available",
            next: "Pick a theme id that themes.list shows for this org, or null to follow the platform.",
          },
          {
            code: "validation_failed",
            next: "Fix the setting as the message says (org-settings.get shows the current values).",
          },
        ],
        precheck: (i, ctx) =>
          precheckBy(async () => {
            await this.settings.check(i);
            const before = await this.settings.get(ctx.orgId);
            this.settings.assertWithinCeiling(before, i);
            await this.settings.assertOnlyNarrows(before, i);
          }),
        summary: async (i, ctx) => {
          const { theme, ...rest } = i;
          const parts = Object.entries(rest)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => `${k} → ${show(v)}`);
          const zhParts = [...parts];
          const enParts = [...parts];
          if (theme !== undefined) {
            // the theme by its name when it is on in this org; any other id is shown as given
            const name = theme?.id == null ? null : await this.themes.nameIn(ctx.orgId, theme.id);
            if (theme === null) {
              zhParts.push("theme → 清除（跟随平台，允许个人选择）");
              enParts.push("theme → cleared (follow the platform, personal picks allowed)");
            } else {
              const zh = theme.id === null ? "跟随平台" : (name?.zh ?? theme.id);
              const en = theme.id === null ? "follow the platform" : (name?.en ?? theme.id);
              zhParts.push(
                `theme → ${zh}（个人选择：${theme.personal === "locked" ? "锁定" : "允许"}）`,
              );
              enParts.push(
                `theme → ${en} (personal picks ${theme.personal === "locked" ? "locked" : "allowed"})`,
              );
            }
          }
          const warn = i.platformTool === "off" || i.platformTool === "read-only";
          return {
            zh: `修改组织设置：${zhParts.join("，")}${
              warn ? `（之后智能体不能再用平台工具${i.platformTool === "off" ? "" : "写入"}）` : ""
            }`,
            en: `Update the org settings: ${enParts.join(", ")}${
              warn
                ? `; from the next call the Platform tool is ${
                    i.platformTool === "off" ? "off" : "read-only"
                  } in this org`
                : ""
            }`,
          };
        },
        run: (input, ctx) =>
          retentionResult(async () => {
            const settings = await this.settings.update(
              ctx.orgId,
              input,
              ctx.actorAccountId,
              undefined,
              viaAgent("org-settings.update", ctx),
              // a person widens the device sandbox settings, never an agent
              { onlyNarrows: true },
            );
            const note =
              input.platformTool === undefined
                ? undefined
                : PLATFORM_TOOL_NOTE[settings.platformTool];
            return {
              settings,
              effectiveNetwork: this.settings.effectiveNetwork(settings),
              ...(note !== undefined && { note }),
            };
          }),
        handoff: (_input, result) => retentionHandoff(result, "/settings/organization"),
      }),
    ]);
  }
}
