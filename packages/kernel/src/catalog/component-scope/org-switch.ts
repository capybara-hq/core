import { templateTypeClashes, templateTypeOf } from "../../agents/templates.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import {
  assertNotPlatformDefault,
  platformDefaultThemeId,
  themesPreview,
} from "../../themes/theme-usage.js";
import {
  agentsUsing,
  type ComponentKind,
  type ComponentRow,
  componentLocked,
  componentOffered,
  componentOn,
  connectorsMadeFrom,
  listedIn,
  loadComponents,
  loadScopeState,
  type PluginFacts,
  pluginFactsOf,
  skillNameClashes,
  switchOf,
  themeIdClashes,
} from "../component-state.js";
import {
  ACTION,
  isUiTheme,
  loadLiveOrgs,
  lockItemShared,
  nameConflictError,
  notFound,
  switchHash,
} from "./helpers.js";
import type { ComponentScopeHost } from "./host.js";
import type { ComponentSwitchResult, SwitchPreviewResult } from "./types.js";

/** Verifies switching `c` on in `orgId` introduces no theme id, skill name, or template type clash. */
async function assertSwitchOnAllowed(
  db: KernelSchemaDb,
  orgId: string,
  kind: ComponentKind,
  c: ComponentRow,
  p: PluginFacts | null,
  listed: boolean,
  on: boolean,
): Promise<void> {
  if (kind === "theme") {
    // theme ids are unique among the themes on in the org (themes spec §6)
    if (on || !componentOn(c, p, listed, true)) return;
    const clash = await themeIdClashes(db, orgId, c, c.name);
    if (clash.length === 0) return;
    const [org] = await loadLiveOrgs(db, orgId);
    throw nameConflictError(
      [
        {
          orgId,
          orgName: org?.name ?? orgId,
          name: c.name,
          skills: [],
          themes: clash.map((x) => x.id),
          plugins: clash.map((x) => x.plugin ?? "platform"),
        },
      ],
      kind,
    );
  }
  if (kind === "connector_template" || on) return;
  const clash =
    kind === "skill"
      ? await skillNameClashes(db, orgId, c, c.name)
      : await templateTypeClashes(db, orgId, c);
  if (clash.skills.length === 0) return;
  const [org] = await loadLiveOrgs(db, orgId);
  const name = kind === "skill" ? c.name : templateTypeOf(c.plugin, c.name);
  throw nameConflictError([{ orgId, orgName: org?.name ?? orgId, name, ...clash }], kind);
}

/**
 * Checks whether switching `c` off in `orgId` is allowed and confirmed.
 * Returns a preview result when `confirmToken` is omitted and `c` is currently on, else `null`.
 */
async function checkSwitchOff(
  db: KernelSchemaDb,
  orgId: string,
  kind: ComponentKind,
  c: ComponentRow,
  p: PluginFacts | null,
  on: boolean,
  confirmToken: string | undefined,
): Promise<Extract<ComponentSwitchResult, { kind: "preview" }> | null> {
  // The platform default theme is locked on in every org (themes spec §7): refused before the
  // preview, inside this transaction
  if (kind === "theme" && on) await assertNotPlatformDefault(db, [c.id], () => "narrower");
  if (componentLocked(c, p)) {
    throw new ApiError(
      "plugin.scope_locked",
      "This component belongs to a built-in plugin: it is on for every organization and cannot be switched off here",
    );
  }
  if (!on) return null;
  const themes =
    kind === "theme" ? await themesPreview(db, new Map([[c.id, new Set([orgId])]])) : undefined;
  const preview = {
    agents: await agentsUsing(db, orgId, kind, [c.id]),
    connectorsKept: kind === "connector_template" ? await connectorsMadeFrom(db, orgId, c.id) : 0,
    // a theme only: other kinds keep the preview (and the hash) they had before themes
    ...(themes !== undefined && { themes }),
  };
  const confirm = switchHash(orgId, c, preview);
  if (confirmToken === undefined) return { kind: "preview", preview, confirm };
  if (confirmToken !== confirm) {
    throw new ApiError(
      "plugin.switch_stale",
      "What switching this component off affects has changed; review it and confirm again",
    );
  }
  return null;
}

/**
 * The org admin's switch of one component (`PUT orgs/:orgId/components/:kind/:id/switch`),
 * executed inside `ComponentScopeService.setSwitch`'s `@Transactional()` boundary.
 */
export async function setOrgComponentSwitch(
  host: ComponentScopeHost,
  orgId: string,
  actor: string,
  kind: ComponentKind,
  id: string,
  body: { enabled: boolean; confirm?: string },
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<ComponentSwitchResult> {
  await host.orgLock.lockAndAuthorize(orgId, actor, ACTION[kind]);
  // The rows an unshare narrows (ruling P3-25) are locked before the scope is read, in its order
  // (plugin, then component): a switch-on never commits against a scope narrowed meanwhile
  const [found] = await loadComponents(host.db, kind, { ids: [id] });
  if (!found) throw notFound();
  if (found.itemId !== null) await lockItemShared(host.db, found.itemId);
  const [c] = await loadComponents(host.db, kind, { ids: [id], forUpdate: true });
  if (!c) throw notFound();
  const st = await loadScopeState(host.db, kind, [c], orgId);
  const p = pluginFactsOf(st, c.itemId, orgId);
  const listed = listedIn(st, c.id, orgId);
  const sw = switchOf(st, c.id, orgId);
  const on = componentOn(c, p, listed, sw);
  // Disabled on the deployment (the component or its plugin): it keeps its scope, so the org's
  // switch can still be turned off, never on; one its scope does not offer the org is unknown
  const stopped = c.disabled || (p?.live === true && p.disabled);
  const offered = componentOffered(
    { ...c, disabled: false },
    p && { ...p, disabled: false },
    listed,
  );
  if (!on && !offered) throw notFound();
  if (body.enabled && stopped) {
    throw new ApiError(
      "plugin.disabled",
      "This component is disabled by the super admin and cannot be switched on",
    );
  }
  if (body.enabled) {
    await assertSwitchOnAllowed(host.db, orgId, kind, c, p, listed, on);
  } else {
    const preview = await checkSwitchOff(host.db, orgId, kind, c, p, on, body.confirm);
    if (preview !== null) return preview;
  }
  if (sw !== body.enabled) {
    await host.scopeWriter.setOrgSwitch({ kind, id: c.id }, orgId, body.enabled, actor, {
      ...(actorTokenId !== undefined && { actorTokenId }),
      ...(auditDetail !== undefined && { auditDetail }),
    });
    await audit(host.db, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "component.org_switched",
      target: c.id,
      detail: {
        kind,
        name: c.name,
        plugin: c.plugin,
        from: sw,
        to: body.enabled,
        ...auditDetail,
      },
    });
  }
  // A connector template switched on where its plugin is installed: its connector now, as an
  // install would make it (plugin pages spec §5.2.2), or an ensure once its provider is available
  if (kind === "connector_template" && body.enabled && componentOn(c, p, listed, true)) {
    await host.installer.createSwitchedOnTemplateConnectorIn(orgId, actor, c.id, {
      deferUnavailable: true,
      ...(actorTokenId !== undefined && { actorTokenId }),
      ...(auditDetail !== undefined && { auditDetail }),
    });
  }
  return {
    kind: "done",
    component: {
      kind,
      id: c.id,
      name: c.name,
      plugin: c.plugin,
      switch: body.enabled,
      on: componentOn(c, p, listed, body.enabled),
      locked: componentLocked(c, p) || isUiTheme(c, await platformDefaultThemeId(host.db)),
    },
  };
}

/**
 * What `setSwitch` would do to the org's switch, read-only (the Platform tool's preview):
 * the component as the org sees it, whether it is `stopped` on the deployment, and for one that
 * is on and can be switched off the preview of the agents that lose it with the `confirm` hash
 * the switch-off needs (both null otherwise). Unknown or not offered -> 404 `component.not_found`.
 */
export async function previewOrgComponentSwitch(
  host: ComponentScopeHost,
  orgId: string,
  kind: ComponentKind,
  id: string,
): Promise<SwitchPreviewResult> {
  const [c] = await loadComponents(host.db, kind, { ids: [id] });
  if (!c) throw notFound();
  const st = await loadScopeState(host.db, kind, [c], orgId);
  const p = pluginFactsOf(st, c.itemId, orgId);
  const listed = listedIn(st, c.id, orgId);
  const sw = switchOf(st, c.id, orgId);
  const on = componentOn(c, p, listed, sw);
  const stopped = c.disabled || (p?.live === true && p.disabled);
  const offered = componentOffered(
    { ...c, disabled: false },
    p && { ...p, disabled: false },
    listed,
  );
  if (!on && !offered) throw notFound();
  const locked = componentLocked(c, p) || isUiTheme(c, await platformDefaultThemeId(host.db));
  let preview = null;
  let confirm = null;
  if (on && !locked) {
    preview = {
      agents: await agentsUsing(host.db, orgId, kind, [c.id]),
      connectorsKept:
        kind === "connector_template" ? await connectorsMadeFrom(host.db, orgId, c.id) : 0,
    };
    confirm = switchHash(orgId, c, preview);
  }
  return {
    component: { kind, id: c.id, name: c.name, plugin: c.plugin, switch: sw, on, locked },
    stopped,
    preview,
    confirm,
  };
}
