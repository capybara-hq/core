import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { notifyItemShared } from "../../inbox/org-notices.js";
import type { PreparedPromotion } from "../component-promotion.js";
import { type ComponentKind, loadComponents } from "../component-state.js";
import {
  assertOwnerListed,
  assertShareable,
  assertShareableTarget,
  newlySharedWith,
} from "../ownership.js";
import type { PluginScope } from "../scope.js";
import { assertScopePreview, COMPONENT_SCOPE_TABLE } from "../scope-writer.js";
import {
  assertKeepsPlatformDefaultTheme,
  assertPromotable,
  gateRow,
  loadEffectiveScope,
  loadListedOrgs,
  nameConflictError,
  notFound,
  virtualOf,
} from "./helpers.js";
import type { ComponentScopeHost } from "./host.js";
import type { AuditOpts, ComponentScopePreview, ComponentView } from "./types.js";

/** Gives the component its own scope, or makes it follow its plugin again, after its preview. */
export async function setComponentScope(
  host: ComponentScopeHost,
  actor: string,
  kind: ComponentKind,
  id: string,
  body: ({ scope: PluginScope; orgs?: string[] } | { follow: true }) & { scopeHash: string },
  opts: AuditOpts = {},
): Promise<ComponentView> {
  const { scopeHash, ...target } = body;
  const r = await host.resolve(kind, id);
  if ("c" in r) {
    await host.writeScope(actor, kind, r.c.id, target, scopeHash, opts, { hashId: id });
    return host.view(kind, r.c.id);
  }
  // An org row not promoted yet (P3-23): a change that shows it to another org promotes it first
  // (ruling P3-3), after the owner and share gate checks on the org row and the preview's hash
  const v = virtualOf(r.org);
  const listed = [r.org.orgId];
  const t = await host.targetOf(v, target, listed);
  if (t.scopeMode === "own" && t.scope === "named" && t.orgs.join() === listed.join()) {
    return host.view(kind, id);
  }
  assertPromotable(r.org);
  assertOwnerListed(gateRow(v), t);
  assertShareable(gateRow(v));
  const p = await host.compute(v, t, { hashId: id, listed });
  assertScopePreview({ kind: "scope", hash: scopeHash }, p, (conflicts) =>
    nameConflictError(conflicts, kind),
  );
  const promotable = kind as "skill" | "agent_template";
  const written = await host.withPromotion(promotable, id, (prepared) =>
    host.writeScope(actor, kind, prepared.platformId, target, scopeHash, opts, {
      hashId: id,
      promote: prepared,
    }),
  );
  return host.view(kind, written);
}

/**
 * `x.hashId`: the id the preview was asked for (an org row's id before its promotion);
 * `x.promote`: the org row to promote first, in this transaction. Returns the id written.
 */
export async function writeComponentScope(
  host: ComponentScopeHost,
  actor: string,
  kind: ComponentKind,
  id: string,
  target: { scope: PluginScope; orgs?: string[] } | { follow: true },
  hash: string,
  opts: AuditOpts,
  x: { hashId: string; promote?: PreparedPromotion },
): Promise<string> {
  let targetId = id;
  const written = await host.scopeWriter.platformChange(
    actor,
    { kind: "scope", hash },
    async () => {
      if (x.promote) targetId = await host.promotion.promote(x.promote, actor);
      const c = await host.component(kind, targetId, true);
      const t = await host.targetOf(c, target);
      if (kind === "theme") await assertKeepsPlatformDefaultTheme(host.db, c, t);
      const from = await loadListedOrgs(host.db, kind, targetId);
      // Its own scope: the owner stays listed (P3-17), widening goes through the share gate (P3-16);
      // following the plugin again takes the plugin's scope, which its own writer gates
      if (t.scopeMode === "own") {
        assertOwnerListed(gateRow(c), t);
        assertShareableTarget(gateRow(c), await loadEffectiveScope(host.db, c, from), t);
      }
      const p = await host.compute(c, t, { hashId: x.hashId });
      return {
        preview: p,
        conflict: (conflicts: ComponentScopePreview["conflicts"]) =>
          nameConflictError(conflicts, kind),
        apply: async () => {
          if (c.scopeMode === t.scopeMode && c.scope === t.scope && from.join() === t.orgs.join()) {
            return targetId;
          }
          const before = await loadEffectiveScope(host.db, c, from);
          await host.scopeWriter.replaceScope({
            kind,
            id: targetId,
            scopeMode: t.scopeMode,
            scope: t.scope,
            orgs: t.orgs,
          });
          // An own scope that newly shows an org-owned component tells its owner (P3-22); not a theme:
          // the `item_shared` notice names plugins, skills and agent templates only
          if (t.scopeMode === "own" && kind !== "connector_template" && kind !== "theme") {
            const shared = newlySharedWith(before, t);
            if (shared === "all_orgs" || shared.length > 0) {
              await notifyItemShared(
                host.db,
                host.hints,
                c.ownerOrgId,
                { kind, id: targetId },
                c.name,
                shared,
              );
            }
          }
          await audit(host.db, {
            actorAccountId: actor,
            ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
            action: "component.scope_changed",
            target: targetId,
            detail: {
              kind,
              name: c.name,
              plugin: c.plugin,
              from: { scopeMode: c.scopeMode, scope: c.scope, orgs: from },
              to: { scopeMode: t.scopeMode, scope: t.scope, orgs: t.orgs },
              ...opts.auditDetail,
            },
          });
          return targetId;
        },
      };
    },
  );
  return written ?? targetId;
}

/**
 * Disables the component on the whole deployment (after its preview, `scopeHash` required) or
 * enables it again (no hash; refused while an org it would be offered to has a skill of its name).
 */
export async function setComponentDisabled(
  host: ComponentScopeHost,
  actor: string,
  kind: ComponentKind,
  id: string,
  body: { disabled: boolean; scopeHash?: string },
  opts: AuditOpts = {},
): Promise<ComponentView> {
  if (body.disabled && body.scopeHash === undefined) {
    throw new ApiError(
      "validation_failed",
      "scopeHash: required when disabling (from POST scope/preview with disabled: true)",
      [{ path: "scopeHash", message: "required when disabling" }],
    );
  }
  await host.writeDisabled(actor, kind, id, body.disabled, body.scopeHash, opts);
  return host.view(kind, id);
}

export async function writeComponentDisabled(
  host: ComponentScopeHost,
  actor: string,
  kind: ComponentKind,
  id: string,
  disabled: boolean,
  hash: string | undefined,
  opts: AuditOpts,
): Promise<void> {
  await host.scopeWriter.platformChange(
    actor,
    disabled ? { kind: "disable", hash } : { kind: "enable" },
    async () => {
      const c = await host.component(kind, id, true);
      if (c.disabled === disabled) return;
      const t = await host.targetOf(c, { disabled });
      if (kind === "theme") await assertKeepsPlatformDefaultTheme(host.db, c, t);
      const p = await host.compute(c, t);
      return {
        preview: p,
        conflict: (conflicts: ComponentScopePreview["conflicts"]) =>
          nameConflictError(conflicts, kind),
        apply: async () => {
          await host.scopeWriter.setDisabled({ kind, id }, disabled);
          await audit(host.db, {
            actorAccountId: actor,
            ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
            action: "component.scope_changed",
            target: id,
            detail: {
              kind,
              name: c.name,
              plugin: c.plugin,
              disabled: { from: c.disabled, to: disabled },
              ...opts.auditDetail,
            },
          });
        },
      };
    },
  );
}

/** Shows or hides the component to orgs outside its `named` list (never makes it usable). */
export async function setComponentShown(
  host: ComponentScopeHost,
  actor: string,
  kind: ComponentKind,
  id: string,
  shown: boolean,
  opts: AuditOpts = {},
): Promise<ComponentView> {
  const r = await host.resolve(kind, id);
  if ("c" in r) {
    await host.writeShown(actor, kind, r.c.id, shown, opts);
    return host.view(kind, r.c.id);
  }
  // An org row not promoted yet is shown to nobody: hiding it changes nothing; showing it goes
  // through the share gate on the org row, then promotes it (rulings P3-3, P3-23)
  if (!shown) return host.view(kind, id);
  assertPromotable(r.org);
  assertShareable(gateRow(virtualOf(r.org)));
  const written = await host.withPromotion(kind as "skill" | "agent_template", id, (prepared) =>
    host.writeShown(actor, kind, prepared.platformId, true, opts, prepared),
  );
  return host.view(kind, written);
}

/**
 * Writes `shown_to_others` inside the caller's `@Transactional()` boundary.
 * `promote`: the org row to promote first, in this transaction. Returns the id written.
 */
export async function writeComponentShown(
  host: ComponentScopeHost,
  actor: string,
  kind: ComponentKind,
  id: string,
  shown: boolean,
  opts: AuditOpts,
  promote?: PreparedPromotion,
): Promise<string> {
  await host.adminLock.lockAndAuthorize(actor);
  let targetId = id;
  if (promote) targetId = await host.promotion.promote(promote, actor);
  const [c] = await loadComponents(host.db, kind, { ids: [targetId], forUpdate: true });
  if (!c) throw notFound();
  // Showing goes through the share gate (P3-16); hiding is always allowed
  if (shown) assertShareable(gateRow(c));
  if (c.shownToOthers === shown) return targetId;
  await host.db
    .updateTable(COMPONENT_SCOPE_TABLE[kind])
    .set({ shown_to_others: shown, updated_at: sql<Date>`now()` as unknown as Date })
    .where("id", "=", targetId)
    .execute();
  await audit(host.db, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    action: "component.shown_changed",
    target: targetId,
    detail: {
      kind,
      name: c.name,
      plugin: c.plugin,
      from: c.shownToOthers,
      to: shown,
      ...opts.auditDetail,
    },
  });
  return targetId;
}
