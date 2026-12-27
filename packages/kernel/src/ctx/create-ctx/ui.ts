import {
  type ExtensionContext,
  type ExtensionManifest,
  resolveUiSlots,
  UI_COMPONENT_KEY_PREFIX,
  UI_VIEW_KEY_PREFIX,
  type UiSlotSpec,
} from "@capybara-hq/plugin-sdk";
import { conversationTopic } from "../../conversations/event-log.js";
import { kernelDb } from "../../db/kernel-schema.js";
import type { InflightTracker } from "../../extensions/inflight.js";
import type { RegistrationLedger } from "../../extensions/ledger.js";
import { platformAllowsCapability } from "../../extensions/platform-capability-policy.js";
import { currentScope, withOrgScope } from "../../infra/database/org-scope.js";
import { can } from "../../orgs/roles.js";
import { EMBED_TICKET_TTL_SECONDS } from "../../ui/embed-tickets.js";
import {
  canUseSlot,
  orgUiTopic,
  PLATFORM_UI_TOPIC,
  PluginUiRegistration,
  type UiBusMessage,
} from "../../ui/registry.js";
import type { createBus } from "../bus.js";
import type { ExtensionAuthority } from "./authority.js";
import { currentOrgRole, currentPlatformAccount, invalidateTargetOk } from "./queries.js";
import type { KernelDeps, UiResolution, VerifiedEmbedClaims } from "./types.js";

export interface UiApis {
  uiReg: PluginUiRegistration;
  uiResolution: UiResolution;
  verifyEmbedToken: (
    token: string,
    opts?: { surfaces?: readonly string[] },
  ) => Promise<VerifiedEmbedClaims | null>;
  ui: ExtensionContext["ui"];
}

/**
 * Builds `ctx.ui`, embed token verification, and the UI registration registry for one extension.
 */
export function createUiApis(
  deps: KernelDeps,
  name: string,
  manifest: ExtensionManifest,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  authority: ExtensionAuthority,
  kernelBus: ReturnType<typeof createBus>,
  ledger: RegistrationLedger,
  inflight: InflightTracker,
): UiApis {
  const uiReg = new PluginUiRegistration(manifest, authority.deny);
  const embedTokens = deps.embedTokens;
  const uiResolution = resolveUiSlots(manifest.ui);
  const uiSlots = new Map<string, UiSlotSpec>(
    uiResolution.resolved.map((r) => [r.contribution.id, r.slot]),
  );

  /** The key a UI view or action id is declared under (a component's server view, or a view). */
  const uiViewKey = (id: string): string =>
    (perms.ui?.views ?? []).includes(id)
      ? `${UI_VIEW_KEY_PREFIX}${id}`
      : `${UI_COMPONENT_KEY_PREFIX}${id}`;

  /** Keep the originating instance and operation keys with each registered UI callback. */
  const trackUi = <A extends { signal: AbortSignal }, R>(
    fn: (args: A) => Promise<R>,
    ownerKey: string,
    operationKey?: string,
  ): ((args: A) => Promise<R>) => {
    const keys = operationKey === undefined ? [ownerKey] : [ownerKey, operationKey];
    return authority.gate(
      (args: A) =>
        inflight.run(
          args.signal,
          (signal) => {
            signal.throwIfAborted();
            return fn({ ...args, signal });
          },
          keys,
        ),
      ownerKey,
    );
  };

  // `ctx.ui.verifyEmbedToken`, also every route record's `verifyEmbed`. Accepts only a token signed
  // for this extension, unexpired and untampered (see ui/embed-token.ts); then one query checks the
  // present: the extension still enabled in that org, the org not deleted, the account active and
  // still a member (PG every time, never cached: tokens already issued stop working at once when the
  // extension is switched off, the member leaves or the account is disabled). The returned role is
  // the current one; a token whose current role is below the minRole of its contribution's slot is
  // refused (A38, UI slots spec §7), and a skill file's token also once the current role may no
  // longer read skills (`skills.read`; the skill's visibility itself is not re-checked). A platform
  // token: the contribution is a `platform.page` and the account is still an active super admin.
  // A file preview token also requires the platform provider to remain available.
  // A share token (file sharing spec §7): the contribution is a `file.preview` and the share is
  // live at the token's generation in its org with this extension enabled there
  // (`ShareLiveness.embedLive`); returned as is (no account, no role). A token of one scope never
  // verifies for another's slots. Anything else is null.
  const verifyEmbedToken = async (
    token: string,
    opts?: { surfaces?: readonly string[] },
  ): Promise<VerifiedEmbedClaims | null> => {
    const claims = embedTokens.verify(token, name);
    if (claims === null) return null;
    // `opts.surfaces`: minted for one of these embed contributions (plan task 3.2c)
    if (opts?.surfaces !== undefined && !opts.surfaces.includes(claims.contribution)) return null;
    const slot = uiSlots.get(claims.contribution);
    if (
      slot?.id === "file.preview" &&
      !(await platformAllowsCapability(kernelDb(deps.db), "file-preview", name))
    ) {
      return null;
    }
    const issuedAt = new Date((claims.exp - EMBED_TICKET_TTL_SECONDS) * 1000);
    if (claims.scope === "platform") {
      if (slot?.id !== "platform.page") return null;
      return (await currentPlatformAccount(deps.db, claims.accountId, issuedAt)) ? claims : null;
    }
    if (claims.scope === "share") {
      if (slot?.id !== "file.preview" || deps.shares === undefined) return null;
      return (await deps.shares.embedLive(name, claims)) ? claims : null;
    }
    if (claims.scope !== "org" || claims.orgId === undefined) return null;
    // the contribution's slot as loaded now: never `platform.page` through an org token, and the
    // current role still meets the slot's minRole (a demoted caller's token stops working)
    if (slot === undefined || slot.id === "platform.page") return null;
    const { orgId, accountId } = claims;
    const role = await withOrgScope(orgId, () =>
      currentOrgRole(deps.db, name, orgId, accountId, issuedAt),
    );
    if (role === undefined || !canUseSlot(slot, role)) return null;
    // a skill file's token: the current role must still read skills (the issuing route's check)
    if (claims.skillFile !== undefined && !can(role, "skills.read")) return null;
    return { ...claims, role };
  };

  /** Ids of the extension's `platform.page` contributions (their invalidate takes no orgId). */
  const platformUi: ReadonlySet<string> = new Set(
    [...uiSlots].filter(([, s]) => s.id === "platform.page").map(([id]) => id),
  );

  const ui: ExtensionContext["ui"] = {
    view(id, render) {
      const gated = typeof render === "function" ? trackUi(render, uiViewKey(id)) : render;
      uiReg.view(id, gated);
      ledger.add({
        kind: "ui.view",
        key: id,
        dispose: async () => {
          if (uiReg.views.get(id) === gated) uiReg.views.delete(id);
        },
      });
    },
    action(id, handler) {
      const gated =
        typeof handler === "function"
          ? trackUi(handler, uiViewKey(id), `ui.action:${id}`)
          : handler;
      uiReg.action(id, gated);
      ledger.add({
        kind: "ui.action",
        key: id,
        dispose: async () => {
          if (uiReg.actions.get(id) === gated) uiReg.actions.delete(id);
        },
      });
    },
    query(id, handler) {
      const gated =
        typeof handler === "function"
          ? trackUi(handler, `${UI_COMPONENT_KEY_PREFIX}${id}`, `ui.query:${id}`)
          : handler;
      uiReg.query(id, gated);
      ledger.add({
        kind: "ui.query",
        key: id,
        dispose: async () => {
          if (uiReg.queries.get(id) === gated) uiReg.queries.delete(id);
        },
      });
    },
    // Verify the target before publishing a refresh hint. Platform pages use their own stream.
    async invalidate(target) {
      const t = uiReg.target(target, platformUi);
      // `queries`: the contribution's component queries are refetched too (full pages spec §4.1)
      const msg: UiBusMessage = {
        kind: "ui",
        plugin: name,
        contribution: t.contribution,
        queries: true,
      };
      if (t.scope === "platform") {
        await kernelBus.publish(PLATFORM_UI_TOPIC, msg);
        return;
      }
      const scope = currentScope();
      const allowed =
        (scope?.kind !== "org" || scope.orgId === t.orgId) &&
        (await withOrgScope(t.orgId, () =>
          invalidateTargetOk(deps.db, name, t.orgId, t.conversationId),
        ));
      if (!allowed) {
        deps.log.debug?.(
          "plugin ui invalidate ignored: plugin not enabled or conversation not in org",
          {
            plugin: name,
            orgId: t.orgId,
            ...(t.conversationId !== undefined && { conversationId: t.conversationId }),
            contribution: t.contribution,
          },
        );
        return;
      }
      await kernelBus.publish(
        t.conversationId !== undefined ? conversationTopic(t.conversationId) : orgUiTopic(t.orgId),
        msg,
      );
    },
    verifyEmbedToken,
  };

  return { uiReg, uiResolution, verifyEmbedToken, ui };
}
