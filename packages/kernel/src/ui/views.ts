import {
  type FormAnswer,
  type JsonValue,
  type Logger,
  UI_ARRANGEABLE_SLOTS,
  UI_LIMITS,
  type UiActionArgs,
  type UiActionResult,
  type UiQueryArgs,
  type UiSlotId,
  type UiView,
  validateUiView,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { isAgentVisibleIn } from "../agents/agent-lookup.js";
import { ClientAccess } from "../client/client-access.service.js";
import { ConversationsService } from "../conversations/conversations.service.js";
import {
  type HostReview,
  issuePersonHandle,
  revokePersonHandle,
} from "../device-access/person-handles.js";
import { ApiError } from "../errors.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { ExtensionHost, type LoadedUiContribution } from "../extensions/host.js";
import { PreviewerRegistry } from "../files/previewers.js";
import { readUiArrangement } from "../identity/settings.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { OrgRole } from "../orgs/roles.js";
import { readOrgSettings } from "../orgs/settings.service.js";
import { accountAuthority } from "../sandbox/device-call-authority.js";
import {
  arrange,
  arrangeBySlot,
  effectiveEntry,
  isSingle,
  keyOf,
  ORG_ARRANGEABLE,
  resolveSingleSlot,
  storedUse,
} from "./arrangement.js";
import { callExtension } from "./call-extension.js";
import { canUseSlot } from "./registry.js";
import { UI_CALL_TIMEOUT_MS, UI_QUERY_TIMEOUT_MS } from "./time-limits.js";
import { jsonBytes } from "./ui.schemas.js";
import {
  findShareEmbedPath,
  resolveEmbedTarget,
  resolveLibraryFileEmbed,
  resolveSkillFileEmbed,
} from "./views/embeds.js";
import {
  actionResultProblems,
  candidatesOf,
  dropForeignOpens,
  listed,
  recordedCard,
  setupObservation,
  withHidden,
} from "./views/helpers.js";
import {
  bridgeAllows,
  platformArgs,
  resolveUiTarget,
  type UiResolveNeed,
} from "./views/resolve.js";
import {
  MAX_LOGGED_PROBLEMS,
  notFound,
  queryNotFound,
  type ResolvedArgs,
  type UiArrangementSlot,
  type UiContributionItem,
  type UiEmbedRequest,
  type UiEmbedTarget,
  type UiOrgTarget,
  type UiPlatformTarget,
  type UiTarget,
  type UiViewsDeps,
  whereOf,
} from "./views/types.js";

export { callExtension } from "./call-extension.js";
export { dropForeignOpens, recordedCard } from "./views/helpers.js";
export type {
  UiArrangementListSlot,
  UiArrangementSingleSlot,
  UiArrangementSlot,
  UiContributionItem,
  UiEmbedRequest,
  UiEmbedTarget,
  UiOrgTarget,
  UiPlatformTarget,
  UiTarget,
} from "./views/types.js";
// a leaf module: the isolated tier reads them too, without importing the UI service
export { UI_CALL_TIMEOUT_MS, UI_QUERY_TIMEOUT_MS };

/**
 * Plugin views (tier 1: schema rendering): lists contributions and invokes plugin `render` / `action`.
 * - Recognizes only plugins enabled in the org and loaded on this replica (enablement queried live);
 * - Every request goes through one gate (`resolve`): the slot's `minRole` (never `platform.page`),
 *   then its scope rule (conversation: readable, like the SSE stream; agent: readable and in this
 *   org; org: the role alone); refused is 404 `ui.not_found`, the same as not existing;
 * - A view takes only the context id of its scope (`conversationId` / `agentId`): a missing one or
 *   one of another scope is 400 `validation_failed`;
 * - A component's server view (`ctx.ui.view(<component id>)`) is served like a view of its slot;
 *   only its views carry `data` (a plain view's `data` is 502 `ui.invalid_view`);
 * - Calls run with a 5 s timeout and abort signal: `render` failure -> 502 `ui.render_failed`,
 *   `action` failure -> 502 `ui.action_failed`, timeout -> 504 `ui.timeout`, invalid view -> 502
 *   `ui.invalid_view`. Errors are logged as warnings and never written to the conversation log.
 * Holds no cross-request state.
 */
@Injectable()
export class UiViews {
  private readonly d: UiViewsDeps;

  constructor(
    @Inject(ExtensionHost) host: ExtensionHost,
    @Inject(ConversationsService) conversations: ConversationsService,
    @Inject(PreviewerRegistry) previewers: PreviewerRegistry,
    @Inject(KernelDb) db: KernelDb,
    @Inject(KERNEL_LOGGER) log: Pick<Logger, "warn">,
    @Inject(EffectiveConfigs) effective: Pick<EffectiveConfigs, "get" | "platform">,
    @Inject(ClientAccess) clientAccess: Pick<ClientAccess, "buildKilled">,
  ) {
    this.d = {
      host,
      buildKilled: (plugin, build) => clientAccess.buildKilled(plugin, build),
      effective,
      // org config rows plus the required bootstrap plugins
      enabledPlugins: (orgId) => host.enabledPlugins(orgId),
      canAccessConversation: (orgId, id, accountId) =>
        conversations.isAccessible(orgId, id, accountId),
      canReadAgent: (orgId, agentId, accountId) =>
        isAgentVisibleIn(db.db, orgId, agentId, accountId),
      checkWritable: async (orgId, id, accountId) => {
        await conversations.writable(orgId, id, accountId);
      },
      previewEmbedAllowed: (t) => previewers.embedAllowed(t),
      skillPreviewEmbed: (t) => previewers.skillEmbed(t),
      recordedCard: (conversationId, callId) => recordedCard(db.db, conversationId, callId),
      orgArrangement: async (orgId) => (await readOrgSettings(db.db, orgId)).uiArrangement,
      platformArrangement: () => readUiArrangement(db.db),
      log,
    };
  }

  /**
   * The contributions the role may use in the org, of one slot or of every org-reachable slot.
   */
  async contributions(
    orgId: string,
    role: OrgRole,
    slot?: UiSlotId,
  ): Promise<UiContributionItem[]> {
    const items = await this.orgBase(orgId, role, slot);
    if (items.length === 0) return items;
    const [org, platform] = await Promise.all([
      this.d.orgArrangement(orgId),
      this.d.platformArrangement(),
    ]);
    const winners = new Map<UiSlotId, string | null>();
    const winnerOf = (s: UiSlotId): string | null => {
      if (!winners.has(s)) {
        const available = new Set(items.filter((i) => i.slot === s).map(keyOf));
        winners.set(s, resolveSingleSlot(s, org?.[s], platform[s], available));
      }
      return winners.get(s) ?? null;
    };
    const shown = items.filter((i) => !isSingle(i.slot) || keyOf(i) === winnerOf(i.slot));
    return arrangeBySlot(shown, (s) => effectiveEntry(org, platform, s).entry);
  }

  /** {@link contributions} before the arrangement: what the role may use, in base order. */
  private async orgBase(
    orgId: string,
    role: OrgRole,
    slot: UiSlotId | undefined,
  ): Promise<UiContributionItem[]> {
    const all = this.d.host.uiContributions();
    if (all.length === 0) return [];
    const enabled = await this.d.enabledPlugins(orgId);
    return listed(
      all.filter(
        (c) =>
          enabled.has(c.plugin) &&
          c.slot.id !== "file.preview" &&
          (slot === undefined || c.slot.id === slot) &&
          canUseSlot(c.slot, role),
      ),
    );
  }

  /**
   * The arrangement page of an org: every org-arrangeable slot with the contributions the role may
   * use.
   */
  async arrangementView(orgId: string, role: OrgRole): Promise<UiArrangementSlot[]> {
    // the page is for people who arrange or at least see the org's UI, not for a guest
    if (role === "guest") throw notFound();
    const [base, org, platform] = await Promise.all([
      this.orgBase(orgId, role, undefined),
      this.d.orgArrangement(orgId),
      this.d.platformArrangement(),
    ]);
    return ORG_ARRANGEABLE.map((slot): UiArrangementSlot => {
      const items = base.filter((i) => i.slot === slot);
      if (isSingle(slot)) {
        return { slot, candidates: candidatesOf(items), ...storedUse(org, platform, slot) };
      }
      const { entry, source } = effectiveEntry(org, platform, slot);
      return { slot, source, items: withHidden(items, entry) };
    });
  }

  /**
   * The platform's arrangement page: every arrangeable slot with the contributions of every running
   * extension (whatever its org enablement).
   */
  async platformArrangementView(): Promise<UiArrangementSlot[]> {
    const [base, platform] = await Promise.all([
      listed(this.d.host.uiContributions().filter((c) => c.slot.id !== "file.preview")),
      this.d.platformArrangement(),
    ]);
    return UI_ARRANGEABLE_SLOTS.map((slot): UiArrangementSlot => {
      const items = base.filter((i) => i.slot === slot);
      if (isSingle(slot)) {
        const { use } = storedUse(undefined, platform, slot);
        return { slot, candidates: candidatesOf(items), use, followsPlatform: false };
      }
      const { entry, source } = effectiveEntry(undefined, platform, slot);
      return { slot, source, items: withHidden(items, entry) };
    });
  }

  /**
   * The `platform.page` contributions of the running extensions, for the admin console (super
   * admins; no org enablement applies). Base order like {@link contributions}.
   */
  async platformContributions(): Promise<UiContributionItem[]> {
    const items = listed(
      this.d.host.uiContributions().filter((c) => c.slot.id === "platform.page"),
    );
    const { entry } = effectiveEntry(
      undefined,
      await this.d.platformArrangement(),
      "platform.page",
    );
    return arrange(items, entry);
  }

  /**
   * Validates an embed contribution request (embed kind, org enablement, conversation/agent/file
   * access) and returns the target used by the caller to sign an embed ticket.
   */
  async embed(t: UiEmbedRequest): Promise<UiEmbedTarget> {
    return resolveEmbedTarget(this.d, t, {
      resolve: (target, need) => this.resolve(target, need),
      skillFileEmbed: (target, fileId) => this.skillFileEmbed(target, fileId),
      libraryFileEmbed: (target, fileId) => this.libraryFileEmbed(target, fileId),
    });
  }

  private async skillFileEmbed(
    t: Omit<UiOrgTarget, "locale"> & {
      skillFile: { skillId: string; version?: number; path: string };
    },
    fileId: string | undefined,
  ): Promise<UiEmbedTarget> {
    return resolveSkillFileEmbed(this.d, t, fileId);
  }

  private async libraryFileEmbed(
    t: Omit<UiOrgTarget, "locale">,
    fileId: string,
  ): Promise<UiEmbedTarget> {
    return resolveLibraryFileEmbed(this.d, t, fileId);
  }

  /**
   * The path of a loaded `file.preview` embed contribution (a share page's embed previewer, file
   * sharing spec §7), else 404 `ui.not_found`.
   */
  shareEmbedPath(plugin: string, contribution: string): string {
    return findShareEmbedPath(this.d, plugin, contribution);
  }

  /** Fetches a view by calling the plugin's `render` handler and validating the returned view. */
  async render(t: UiTarget): Promise<UiView> {
    const { entry, args } = await this.resolve(t, "render");
    const render = entry.render as NonNullable<LoadedUiContribution["render"]>;
    const view = await this.call(t, "render", (signal) => render({ ...args, signal }));
    // `data` only from a component's view (client extensions spec §5.2)
    this.check(
      t,
      "render",
      validateUiView(view, { component: entry.contribution.kind === "component" }),
    );
    return dropForeignOpens(view, this.panels(t.plugin));
  }

  /** Executes a view action (button click / form submit) and validates the returned result. */
  async act(
    t: UiTarget,
    input: { actionId: string; payload?: unknown; answer?: FormAnswer },
  ): Promise<UiActionResult & { hostReview?: HostReview }> {
    const { entry, args } = await this.resolve(t, "action");
    // a component's action takes a form-sized payload; a view's button keeps the view limit
    if (
      entry.contribution.kind !== "component" &&
      input.payload !== undefined &&
      jsonBytes(input.payload) > UI_LIMITS.payloadBytes
    ) {
      throw new ApiError(
        "validation_failed",
        `payload must be at most ${UI_LIMITS.payloadBytes} bytes as JSON`,
      );
    }
    const setup = setupObservation(t, entry, input);
    const action = entry.action as NonNullable<LoadedUiContribution["action"]>;
    // an org action runs for its person: a kernel-issued handle, live only while it runs
    const person =
      args.scope === "platform"
        ? undefined
        : issuePersonHandle(
            args.orgId,
            args.accountId,
            t.scope !== "platform" && t.fromSession === true ? undefined : null,
            undefined,
            // the person of this request (its route's guard: a click in the UI or the inbox)
            uiHandlerAuthority({ accountId: args.accountId, conversationId: null }),
            setup,
          );
    let r: unknown;
    try {
      r = await this.call(t, "action", (signal) =>
        action({
          ...args,
          signal,
          actionId: input.actionId,
          ...(person !== undefined && { person }),
          ...(input.payload !== undefined && { payload: input.payload }),
          ...(input.answer !== undefined && { answer: input.answer }),
        } as UiActionArgs),
      );
    } finally {
      if (person !== undefined) revokePersonHandle(person);
    }
    const component = entry.contribution.kind === "component";
    this.check(t, "action", actionResultProblems(r, component));
    const res = r as {
      view?: UiView;
      toast?: { zh: string; en: string };
      tone?: "success" | "error";
      invalidate?: string[];
    };
    // the query names to refetch: a component's only (plugin full pages spec §4.1)
    const inv =
      component && res.invalidate !== undefined ? { invalidate: [...res.invalidate] } : {};
    if (res.view !== undefined) {
      return { view: dropForeignOpens(res.view, this.panels(t.plugin)), ...inv };
    }
    return res.toast !== undefined
      ? {
          toast: { zh: res.toast.zh, en: res.toast.en },
          ...(res.tone !== undefined && { tone: res.tone }),
          // A detached start reports progress. Only a completed refusal carries the handoff.
          ...(res.tone === "error" &&
            setup?.attempts === 1 &&
            setup.review && { hostReview: setup.review }),
          ...inv,
        }
      : inv;
  }

  /**
   * Runs a component's named query (`ctx.ui.query`, plugin full pages spec §4.1).
   */
  async query(
    t: UiTarget,
    input: { query: string; params?: unknown },
  ): Promise<{ data: JsonValue }> {
    let resolved: Awaited<ReturnType<UiViews["resolve"]>>;
    try {
      resolved = await this.resolve(t, "query");
    } catch (e) {
      if (e instanceof ApiError && e.code === "ui.not_found") {
        throw queryNotFound();
      }
      throw e;
    }
    const params = (input.params ?? null) as JsonValue;
    if (jsonBytes(params) > UI_LIMITS.componentQueryParamsBytes) {
      throw new ApiError(
        "ui.query_params_too_large",
        `params must be at most ${UI_LIMITS.componentQueryParamsBytes} bytes as JSON`,
      );
    }
    const handler = resolved.entry.query as NonNullable<LoadedUiContribution["query"]>;
    const scopeField = t.scope === "platform" ? { scope: "platform" } : { orgId: t.orgId };
    const data = await callExtension({
      log: this.d.log,
      plugin: t.plugin,
      what: "query",
      fields: { plugin: t.plugin, contribution: t.id, query: input.query, ...scopeField },
      timeoutMs: UI_QUERY_TIMEOUT_MS,
      failCode: "ui.query_failed",
      timeoutCode: "ui.query_timeout",
      unloaded: queryNotFound,
      failMessage: `Plugin ${t.plugin} failed to answer query ${input.query} of ${t.id}`,
      fn: async (signal) => {
        const a = resolved.args;
        // an org query runs for its person: a kernel-issued handle, live only while it runs
        const person =
          a.scope === "platform"
            ? undefined
            : issuePersonHandle(
                a.orgId,
                a.accountId,
                t.scope !== "platform" && t.fromSession === true ? undefined : null,
                undefined,
                // the person of this request (its route's guard: a page or a component query)
                uiHandlerAuthority({ accountId: a.accountId, conversationId: null }),
              );
        try {
          return await handler({
            ...a,
            query: input.query,
            params,
            signal,
            ...(person !== undefined && { person }),
          } as UiQueryArgs);
        } finally {
          if (person !== undefined) revokePersonHandle(person);
        }
      },
    });
    let json: string | undefined;
    try {
      json = JSON.stringify(data);
    } catch {
      json = undefined;
    }
    const bytes = json === undefined ? undefined : Buffer.byteLength(json, "utf8");
    if (bytes === undefined || bytes > UI_LIMITS.componentQueryBytes) {
      this.d.log.warn("plugin ui query returned a result that is not JSON or too large", {
        plugin: t.plugin,
        contribution: t.id,
        query: input.query,
        ...scopeField,
        ...(bytes !== undefined && { bytes }),
      });
      throw new ApiError(
        "ui.query_result_too_large",
        `Plugin ${t.plugin} returned a query result that is not JSON of at most ${UI_LIMITS.componentQueryBytes} bytes`,
      );
    }
    return { data };
  }

  /** Ids of the extension's live `panel` contributions. */
  private panels(plugin: string): Set<string> {
    return new Set(
      this.d.host
        .uiContributions()
        .filter((c) => c.plugin === plugin && c.slot.id === "conversation.panel")
        .map((c) => c.contribution.id),
    );
  }

  private async bridgeAllows(t: UiTarget): Promise<boolean> {
    return bridgeAllows(this.d, t);
  }

  private async resolve(
    t: UiTarget,
    need: UiResolveNeed,
  ): Promise<{ entry: LoadedUiContribution; args: ResolvedArgs }> {
    return resolveUiTarget(
      this.d,
      t,
      need,
      (target) => this.bridgeAllows(target),
      (target, entry) => this.platformArgs(target, entry),
    );
  }

  private platformArgs(t: UiPlatformTarget, entry: LoadedUiContribution): ResolvedArgs {
    return platformArgs(this.d, t, entry);
  }

  /** Calls a plugin handler with timeout and abort signal; maps throws to 502 and timeouts to 504. */
  private call<T>(
    t: UiTarget,
    what: "render" | "action",
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    return callExtension({
      log: this.d.log,
      plugin: t.plugin,
      what,
      fields: { plugin: t.plugin, contribution: t.id, ...whereOf(t) },
      timeoutMs: UI_CALL_TIMEOUT_MS,
      unloaded: notFound,
      failCode: what === "render" ? "ui.render_failed" : "ui.action_failed",
      failMessage: `Plugin ${t.plugin} failed to ${what} ${t.id}`,
      fn,
    });
  }

  /** Logs a warning (first few problems) and throws 502 `ui.invalid_view` on invalid results. */
  private check(t: UiTarget, what: "render" | "action", problems: string[]): void {
    if (problems.length === 0) return;
    this.d.log.warn(`plugin ui ${what} returned an invalid view`, {
      plugin: t.plugin,
      contribution: t.id,
      ...whereOf(t),
      problems: problems.slice(0, MAX_LOGGED_PROBLEMS),
    });
    throw new ApiError("ui.invalid_view", `Plugin ${t.plugin} returned an invalid view`);
  }
}

/**
 * This module's request-borne owner authority: a UI action or query handler's person, whose account the route guard of this request set. Its calls are pinned by
 * `device-call-authority-callers.test.ts`; a job never calls it (jobs pass `WORKER_AUTHORITY`).
 */
function uiHandlerAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}
