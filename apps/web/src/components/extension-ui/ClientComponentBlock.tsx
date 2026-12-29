"use client";

import { EmptyState, LoadFailed, SkeletonBars, Text, useToast } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  Component,
  type ComponentType,
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRouter } from "../../i18n/navigation";
import { reloadDocument } from "../../lib/browser";
import type { ClientExtensionItem } from "../../lib/client-extensions";
import type { FormAnswer } from "../../lib/conversations";
import { applyParamChanges, capPageParams, searchOf } from "../../lib/page-params";
import { deploymentSettingsQuery } from "../../lib/query/admin";
import { retryOnMountOf } from "../../lib/query/client";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { pluginQueryQuery, refreshUiViews } from "../../lib/query/ui";
import {
  openUiViewStream,
  postUiAction,
  type UiContributionItem,
  type UiLocale,
  type UiView,
  uiKey,
  uiLocale,
} from "../../lib/ui";
import { useErrorMessage } from "../../lib/use-error-message";
import { isDisabledForSession } from "../client-ext/crash-budget";
import {
  type ActionFn,
  type HostApi,
  HostContext,
  type HostContextValue,
  type NavigateTarget,
  type QueryState,
  useHostServices,
  type ViewState,
} from "../client-ext/host-api";
import { useClientHostControls, useClientRegistry } from "../client-ext/registry";
import { BlockBoundary } from "../conversation/BlockBoundary";
import { useSetupReview } from "../owner-review";
import { targetKey, useExtensionViews, type ViewTarget } from "./ExtensionViewTab";
import { HostNoticeProvider, TemplateGuard } from "./template-guard";

/**
 * The slot args a component is rendered with (its slot's scope args, client extensions spec §5.2):
 * what its server view and actions are read with. `orgId` null: a platform page.
 */
export interface ComponentArgs {
  orgId: string | null;
  conversationId?: string;
  agentId?: string;
  item?: string;
  card?: { callId: string; key?: string };
  /** An `org.page` component's URL params (plugin full pages spec §5). */
  params?: Record<string, string>;
}

const NO_PARAMS: Record<string, string> = Object.freeze({}) as Record<string, string>;

/** What a component's query hook reads: provided per rendered component by its host. */
interface QueryScope {
  orgId: string | null;
  plugin: string;
  id: string;
  conversationId?: string;
  agentId?: string;
  locale: UiLocale;
  /** The component ran a query: the host listens for its contribution's invalidations. */
  queried(): void;
}

const QueryScopeContext = createContext<QueryScope | null>(null);

/**
 * One component query (`usePluginQuery` through the host api; plugin full pages spec §4.1): the
 * TanStack read of `pluginQueryQuery`, served `staleMs` (default 0) fresh, not retried (the
 * component's retry is `refetch`, which invalidates the read). A failure is `status: "error"`
 * with the localized message. It is the host api's `query` itself, so it reads its component from
 * the host's context.
 */
function useComponentQuery<T>(
  query: string,
  params: unknown,
  opts: { staleMs?: number },
): QueryState<T> {
  const scope = useContext(QueryScopeContext);
  if (scope === null)
    throw new Error("usePluginQuery() runs only inside a component the host drew");
  const qc = useQueryClient();
  const messageOf = useErrorMessage();
  const { orgId, plugin, id, conversationId, agentId, locale } = scope;
  const q = pluginQueryQuery(orgId, { plugin, id }, query, params, {
    ...(conversationId !== undefined && { conversationId }),
    ...(agentId !== undefined && { agentId }),
    locale,
  });
  const r = useQuery({
    ...q,
    staleTime: opts.staleMs ?? 0,
    retry: false,
  });
  const queried = scope.queried;
  useEffect(() => {
    queried();
  }, [queried]);
  const queryKey = q.queryKey;
  const hash = JSON.stringify(queryKey);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key's hash stands for the key
  const refetch = useCallback(() => {
    void qc.invalidateQueries({ queryKey, exact: true });
  }, [qc, hash]);
  const error = r.error;
  return useMemo<QueryState<T>>(() => {
    if (r.status === "error") {
      return { data: r.data as T | undefined, status: "error", error: messageOf(error), refetch };
    }
    return {
      data: r.data as T | undefined,
      status: r.status === "success" ? "ready" : "loading",
      refetch,
    };
  }, [r.status, r.data, error, messageOf, refetch]);
}

type Render = ComponentType<Record<string, unknown>>;

/** A contribution's client component in the document's registry: its render, or why there is none. */
export type ComponentLookup =
  | { status: "ready"; render: Render }
  | { status: "loading" }
  /** Not delivered, failed to load, off (safe mode, kill switch, crash budget) or not built. */
  | { status: "none" };

const LOADING: ComponentLookup = { status: "loading" };
const NONE: ComponentLookup = { status: "none" };

type ComponentRef = Pick<UiContributionItem, "plugin" | "id" | "slot" | "kind">;

/** Whether the document's client set delivers this component (an entry listing it, same slot). */
const delivered = (item: ClientExtensionItem | undefined, c: ComponentRef): boolean =>
  item !== undefined &&
  item.entry !== null &&
  item.components.some((x) => x.id === c.id && x.slot === c.slot);

/**
 * Looks a `component` contribution up in the client registry (spec §11): `ready` once its plugin's
 * entry loaded and activated a component of that id bound to the same slot; `loading` while the
 * entry loads, and before the host starts loading (the server render and the first client render)
 * when the document's set delivers it; `none` otherwise (safe mode and the kill switch leave the
 * set and the registry empty; a failed or session-disabled plugin is `failed` / `disabled`).
 */
export function useClientComponent(c: ComponentRef | undefined): ComponentLookup {
  const registry = useClientRegistry();
  const controls = useClientHostControls();
  if (c === undefined || c.kind !== "component") return NONE;
  const entry = registry[c.plugin];
  if (entry === undefined) return delivered(controls.item(c.plugin), c) ? LOADING : NONE;
  if (entry.status === "loading") return LOADING;
  if (entry?.status !== "ready") return NONE;
  const comp = entry.definition?.components?.[c.id];
  return comp !== undefined && comp.slot === c.slot
    ? { status: "ready", render: comp.render }
    : NONE;
}

/**
 * The contributions a page may offer (a title-bar entry, a list): views and embeds, and components
 * the document's client set delivers and that are not off (safe mode, the kill switch, a withdrawn
 * plugin or a spent crash budget offer none). A component whose load failed is still offered: it
 * shows its failure line. The session's crash-budget list is read by the host's first layout
 * effect, so on the server and in the first client render a session-disabled component is still
 * offered (hydration stays consistent); it drops out before the first paint of a client navigation.
 */
export function useOfferedContributions(items: UiContributionItem[]): UiContributionItem[] {
  const registry = useClientRegistry();
  const controls = useClientHostControls();
  return useMemo(
    () =>
      items.filter(
        (c) =>
          c.kind !== "component" ||
          (delivered(controls.item(c.plugin), c) && registry[c.plugin]?.status !== "disabled"),
      ),
    [items, registry, controls],
  );
}

/**
 * The admin console's platform pages it may offer (its sidebar's 扩展 group). The console document
 * loads no client set (a platform page's own document loads only its plugin's), so a component page
 * is offered unless its code is off as far as this document can tell: safe mode, the kill switch or
 * its list (the deployment settings, read only when a component page is listed), or the plugin
 * switched off in this document or for its build in this session (the crash budget).
 */
export function useOfferedPlatformPages(items: UiContributionItem[]): UiContributionItem[] {
  const registry = useClientRegistry();
  const controls = useClientHostControls();
  const components = items.some((c) => c.kind === "component");
  const q = deploymentSettingsQuery();
  const kill = useQuery({
    ...q,
    enabled: components && !controls.safe,
    retryOnMount: retryOnMountOf(q.queryKey),
  }).data?.clientExtensions;
  return useMemo(
    () =>
      items.filter((c) => {
        if (c.kind !== "component") return true;
        if (controls.safe || kill?.enabled === false || kill?.disabled.includes(c.plugin))
          return false;
        if (registry[c.plugin]?.status === "disabled") return false;
        const item = controls.item(c.plugin);
        return item === undefined || !isDisabledForSession(item.plugin, item.build);
      }),
    [items, registry, controls, kill],
  );
}

/**
 * Where a `component` contribution stands in this document: `ready`, `loading`, `failed` (the set
 * delivers it but its entry failed to load or lacks it) or `off` (safe mode, the kill switch, a
 * plugin outside the document's set, withdrawn or switched off by the crash budget).
 */
export function useComponentAvailability(c: ComponentRef): "ready" | "loading" | "failed" | "off" {
  const found = useClientComponent(c);
  const registry = useClientRegistry();
  const controls = useClientHostControls();
  if (found.status !== "none") return found.status;
  if (!delivered(controls.item(c.plugin), c)) return "off";
  return registry[c.plugin]?.status === "disabled" ? "off" : "failed";
}

/** The `component` contributions whose client component is ready (registered and active). */
export function useReadyContributions(items: UiContributionItem[]): UiContributionItem[] {
  const registry = useClientRegistry();
  return useMemo(
    () =>
      items.filter((c) => {
        const entry = registry[c.plugin];
        const comp = entry?.status === "ready" ? entry.definition?.components?.[c.id] : undefined;
        return c.kind === "component" && comp !== undefined && comp.slot === c.slot;
      }),
    [items, registry],
  );
}

/**
 * Whether the document's client set has a plugin, not failed or off, with a component for `slot`
 * (the viewer's components of the set, spec §9.2). The shell slots read the contributions only
 * then: a document without client code for them makes no read and draws the built-in.
 */
export function useSlotHasClientCode(slot: string): boolean {
  const registry = useClientRegistry();
  const controls = useClientHostControls();
  return Object.entries(registry).some(
    ([plugin, e]) =>
      (e.status === "loading" || e.status === "ready") &&
      (controls.item(plugin)?.components.some((c) => c.slot === slot) ?? false),
  );
}

/**
 * Renders one client component inside its host context (the plugin, contribution, slot, args and
 * the host api the plugin-client hooks read). The component gets its slot's props plus `plugin`,
 * `contribution` and `slot`. The server view is read only once the component asks for it
 * (`useView`): a component's server side is optional.
 */
export function ComponentHost({
  c,
  args,
  render,
  hostProps,
  templateGuard,
}: {
  c: UiContributionItem;
  args: ComponentArgs;
  render: Render;
  hostProps: Record<string, unknown>;
  /**
   * A `frame: "page"` component: it must render exactly one forwarded page template (any other
   * component none), and the host's live-refresh line goes into that template's head.
   */
  templateGuard?: boolean;
}) {
  const { plugin, id, slot } = c;
  const qc = useQueryClient();
  const router = useRouter();
  const services = useHostServices(plugin, id);
  const locale = uiLocale(useLocale());
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const { orgId, conversationId, agentId, item, card } = args;
  const callId = card?.callId;
  const cardKey = card?.key;
  const target = useMemo<ViewTarget>(
    () => ({
      plugin,
      id,
      ...(item !== undefined && { item, key: `${uiKey(plugin, id)}/${item}` }),
      ...(callId !== undefined && {
        card: { callId, ...(cardKey !== undefined && { key: cardKey }) },
        key: `${uiKey(plugin, id)}#${callId}`,
      }),
    }),
    [plugin, id, item, callId, cardKey],
  );
  const key = targetKey(target);

  // The view is read once the component reads `useView()` (a getter below), not before. The read
  // happens during the component's render, where no state may be set: the request is made in the
  // effect after this commit. (A microtask from the render ran before React mounted the tree,
  // which React 19 reports as a state update on a component that has not mounted yet.)
  const [wanted, setWanted] = useState(false);
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current && !wanted) setWanted(true);
  });
  const targets = useMemo(() => (wanted ? [target] : []), [wanted, target]);
  const views = useExtensionViews(orgId, targets, {
    ...(conversationId !== undefined && { conversationId }),
    ...(agentId !== undefined && { agentId }),
    locale,
  });
  const viewsRef = useRef(views);
  viewsRef.current = views;
  const state = views.states[key];
  const retry = useCallback(() => viewsRef.current.retry(key), [key]);
  const view = useMemo<ViewState>(
    () =>
      state?.kind === "ready"
        ? { view: state.view, status: "ready", retry }
        : { view: null, status: state?.kind === "error" ? "failed" : "loading", retry },
    [state, retry],
  );

  // The answer is a new view (it replaces the component's) or a toast; the query names it lists
  // (`invalidate`, a component's only) are read again before the action resolves.
  const { mutateAsync } = useAppMutation({
    fn: (req: { actionId: string; payload?: unknown; answer?: FormAnswer }) =>
      postUiAction(orgId, plugin, id, {
        ...req,
        ...(conversationId !== undefined && { conversationId }),
        ...(agentId !== undefined && { agentId }),
        locale,
      }),
    invalidates: (_v, r) =>
      r?.invalidate === undefined
        ? []
        : r.invalidate.map((name) =>
            orgId === null
              ? keys.deployment().pluginQueries(plugin, id, name)
              : keys.org(orgId).pluginQueries(plugin, id, name),
          ),
  });
  const { handoff: setupReview, click: setupClick } = useSetupReview(c, orgId);
  const latest = useRef({ mutateAsync, toast, errorMessage, setupReview });
  latest.current = { mutateAsync, toast, errorMessage, setupReview };
  const action = useCallback<ActionFn>(
    async (actionId, input) => {
      const { mutateAsync: run, toast: show, errorMessage: messageOf } = latest.current;
      const handoff = latest.current.setupReview(actionId, input?.payload);
      let r: Awaited<ReturnType<typeof postUiAction>>;
      try {
        r = await run({
          actionId,
          ...(input?.payload !== undefined && { payload: input.payload }),
          ...(input?.answer !== undefined && { answer: input.answer as FormAnswer }),
        });
      } catch (e) {
        throw new Error(messageOf(e));
      }
      const invalidate = r?.invalidate === undefined ? {} : { invalidate: [...r.invalidate] };
      if (r?.hostReview && handoff?.(r.hostReview)) return invalidate;
      if (r !== undefined && "view" in r) {
        viewsRef.current.setView(key, r.view);
        return { view: r.view as UiView, ...invalidate };
      }
      if (r?.toast) {
        // shown by the host, as for a view's action; the component gets the text too
        show[r.tone ?? "success"](r.toast[locale]);
        return {
          toast: r.toast[locale],
          ...(r.tone !== undefined && { tone: r.tone }),
          ...invalidate,
        };
      }
      return invalidate;
    },
    [key, locale],
  );

  // Component queries: once one runs, the org UI stream's `event: ui` frames with `queries` for
  // this contribution read its queries again, and so do the stream's first open (a change between
  // the first read and the subscription; only queries answered before the subscription started)
  // and every reconnect (which may have missed some).
  const [listening, setListening] = useState(false);
  const [liveLost, setLiveLost] = useState(false);
  const queried = useCallback(() => setListening(true), []);
  // ssr-exempt: live updates after first paint (the UI stream)
  useEffect(() => {
    if (!listening) return;
    const queryKey =
      orgId === null
        ? keys.deployment().pluginQueries(plugin, id)
        : keys.org(orgId).pluginQueries(plugin, id);
    // Joining an unfinished first read can leave its pre-disconnect result in the cache.
    // Coalesce invalidations behind it so one fresh read follows.
    const all = () => refreshUiViews(qc, queryKey);
    // the first open reads only what was read before the subscription started: a query answered
    // after that (a page load's first read) is not fetched a second time, nor is one still in
    // flight cancelled and sent again
    const started = Date.now();
    const stale = () =>
      void qc.invalidateQueries(
        { queryKey, predicate: (q) => q.state.dataUpdatedAt < started },
        { cancelRefetch: false },
      );
    return openUiViewStream(orgId, setLiveLost, {
      onUi: (r) => {
        if (r.queries === true && r.plugin === plugin && r.contribution === id) all();
      },
      onOpen: stale,
      onReconnect: all,
    });
  }, [listening, orgId, plugin, id, qc]);
  const tPage = useTranslations("pluginPage");
  const queryScope = useMemo<QueryScope>(
    () => ({
      orgId,
      plugin,
      id,
      ...(conversationId !== undefined && { conversationId }),
      ...(agentId !== undefined && { agentId }),
      locale,
      queried,
    }),
    [orgId, plugin, id, conversationId, agentId, locale, queried],
  );

  // Page params and navigation (plugin full pages spec §5): `{ params }` on this page only.
  // The params the next `{ params }` starts from: the page's, or the last navigation's until the
  // page's next params arrive (two quick calls must not drop the first one's change).
  const pageParams = args.params ?? NO_PARAMS;
  const paramsRef = useRef(pageParams);
  const seenParams = useRef(pageParams);
  if (seenParams.current !== pageParams) {
    seenParams.current = pageParams;
    paramsRef.current = pageParams;
  }
  const navigate = useCallback(
    (to: NavigateTarget) => {
      const page = (pid: string, params: Record<string, string>) =>
        `/p/${encodeURIComponent(plugin)}/${encodeURIComponent(pid)}${searchOf(capPageParams(params, { navigated: true }))}`;
      if (orgId === null) throw new Error("navigate() is not available on a platform page");
      if ("params" in to) {
        if (slot !== "org.page") {
          throw new Error("navigate({ params }) works only on a plugin page (slot org.page)");
        }
        const next = capPageParams(applyParamChanges(paramsRef.current, to.params), {
          navigated: true,
        });
        paramsRef.current = next;
        const url = page(id, next);
        if (to.replace) router.replace(url, { scroll: false });
        else router.push(url, { scroll: false });
        return;
      }
      if ("page" in to) {
        router.push(page(to.page.id, to.page.params ?? {}));
        return;
      }
      router.push(`/chat/${encodeURIComponent(to.conversation)}`);
    },
    [orgId, plugin, id, slot, router],
  );

  const api = useMemo<HostApi>(() => {
    const value = {
      ...services,
      action,
      query: useComponentQuery,
      pageParams,
      navigate,
    } as HostApi;
    Object.defineProperty(value, "view", {
      enumerable: true,
      get: () => {
        asked.current = true;
        return view;
      },
    });
    return value;
  }, [services, action, view, pageParams, navigate]);

  const scopeArgs = useMemo(() => {
    const out: Record<string, unknown> = {};
    if (conversationId !== undefined) out.conversationId = conversationId;
    if (agentId !== undefined) out.agentId = agentId;
    if (item !== undefined) out.item = item;
    if (callId !== undefined) out.card = { callId, ...(cardKey !== undefined && { key: cardKey }) };
    return out;
  }, [conversationId, agentId, item, callId, cardKey]);
  const ctx = useMemo<HostContextValue>(
    () => ({
      plugin,
      contribution: id,
      slot,
      args: scopeArgs,
      api,
      ...(slot === "org.page" && c.frame === "page" && { setupClick }),
    }),
    [plugin, id, slot, scopeArgs, api, c.frame, setupClick],
  );
  const body = createElement(render, { ...hostProps, plugin, contribution: id, slot });
  const liveLostLine = liveLost ? (
    <Text variant="small" tone="warn">
      {tPage("liveLost")}
    </Text>
  ) : null;
  return (
    <HostContext.Provider value={ctx}>
      <QueryScopeContext.Provider value={queryScope}>
        {templateGuard ? (
          // a page-frame component draws its whole page: the line goes into its template's head
          <HostNoticeProvider value={liveLostLine}>
            <TemplateGuard where={uiKey(plugin, id)}>{body}</TemplateGuard>
          </HostNoticeProvider>
        ) : (
          <>
            {liveLostLine}
            <TemplateGuard where={uiKey(plugin, id)} expected={0}>
              {body}
            </TemplateGuard>
          </>
        )}
      </QueryScopeContext.Provider>
    </HostContext.Provider>
  );
}

/**
 * The error boundary of a client component that has a fallback instead of a failure line (a
 * replaceable slot: the built-in; the overlay: nothing; spec §10.3). Once it caught, it stays on
 * the fallback for this mount (no retry on re-render, so one crash is reported once); `onError`
 * hears the catch.
 */
export class ClientBoundary extends Component<
  { fallback: ReactNode; onError(error: unknown): void; children?: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    this.props.onError(error);
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * A `component` contribution in a list slot (client extensions spec §11): nothing until its module
 * is registered (nothing on the server or the first client render, so hydration never mismatches),
 * then the component inside its own `BlockBoundary` (a crash shows the block's failure line and is
 * reported to the host, which counts it against the plugin's crash budget). `frame` draws the
 * slot's frame around the block (the section, panel, card or form section the views get), only
 * once the component is there; `quiet` (the overlay) draws nothing instead of the failure line.
 */
export function ClientComponentBlock({
  c,
  args,
  hostProps,
  frame,
  quiet,
  page,
}: {
  c: UiContributionItem;
  args: ComponentArgs;
  hostProps: Record<string, unknown>;
  frame?: (body: ReactNode) => ReactNode;
  quiet?: boolean;
  /**
   * A `frame: "page"` component (plugin full pages spec §2): drawn without a frame, inside the
   * template guard; its failure line is drawn inside `page` (the host's page around it).
   */
  page?: (body: ReactNode) => ReactNode;
}): ReactNode {
  const found = useClientComponent(c);
  const controls = useClientHostControls();
  const locale = uiLocale(useLocale());
  const onError = useCallback(
    (error: unknown) => controls.reportError(c.plugin, c.id, "render", error),
    [controls, c.plugin, c.id],
  );
  if (found.status !== "ready") return null;
  const body = (
    <ComponentHost
      c={c}
      args={args}
      render={found.render}
      hostProps={hostProps}
      templateGuard={page !== undefined}
    />
  );
  const block = quiet ? (
    <ClientBoundary fallback={null} onError={onError}>
      {body}
    </ClientBoundary>
  ) : (
    <BlockBoundary name={c.title[locale]} onError={onError} {...(page && { failedFrame: page })}>
      {body}
    </BlockBoundary>
  );
  return frame ? frame(block) : block;
}

/**
 * A `component` contribution that is the body of a page or a section (`org.page`, `platform.page`,
 * `agent.detail.section`; client extensions spec §10.3): the host always draws it, like a
 * component panel. The component in its block once ready; the loading state while its module
 * loads; the failure line (retry reloads the page) when its load failed; the designed "not
 * available" state when its code is off (safe mode, the kill switch, a spent crash budget, a
 * withdrawn plugin). `size`: the empty state's (`page` for a page body, `panel` inside a section).
 */
export function ClientComponentBody({
  c,
  args,
  hostProps,
  size,
  page,
}: {
  c: UiContributionItem;
  args: ComponentArgs;
  hostProps: Record<string, unknown>;
  size: "page" | "panel";
  /**
   * A `frame: "page"` component: the host's page drawn around every state but the component's
   * own (which draws its page itself, plugin full pages spec §2).
   */
  page?: (body: ReactNode) => ReactNode;
}): ReactNode {
  const t = useTranslations("clientExtensions");
  const locale = uiLocale(useLocale());
  const state = useComponentAvailability(c);
  if (state === "ready") {
    return (
      <ClientComponentBlock
        c={c}
        args={args}
        hostProps={hostProps}
        {...(page !== undefined && { page })}
      />
    );
  }
  const framed = (body: ReactNode) => (page ? page(body) : body);
  if (state === "loading") return framed(<SkeletonBars />);
  if (state === "failed") {
    return framed(
      <LoadFailed name={c.title[locale]} reason={t("componentFailed")} onRetry={reloadDocument} />,
    );
  }
  return framed(<EmptyState size={size} text={t("componentOff")} hint={t("componentOffHint")} />);
}
