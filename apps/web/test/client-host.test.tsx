// Client extensions spec §9.4, §9.6, §10, §11: the client host imports the entries of the
// document's set (through the loader seam `ClientHost.load`), checks them, keeps the registry,
// applies the crash budget, reports once, feeds the plugins' `events`, withdraws plugins no longer
// listed and turns client navigations across the boundary into document loads.
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { type ComponentType, type ReactNode, useContext, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { ClientHost, ClientHostRoot } from "../src/components/client-ext/ClientHost";
import { DISABLED_KEY } from "../src/components/client-ext/crash-budget";
import { type CapybaraEvent, emitClientEvent } from "../src/components/client-ext/events";
import {
  HostContext,
  type HostContextValue,
  PLUGIN_CLIENT,
  useHostServices,
} from "../src/components/client-ext/host-api";
import {
  type ClientHostControls,
  useClientHostControls,
  useClientRegistry,
  useShellBanner,
} from "../src/components/client-ext/registry";
import { RunStateProvider, usePublishRunState } from "../src/components/client-ext/run-state";
import type { ClientExtensionItem, ClientExtensionsResponse } from "../src/lib/client-extensions";
import { DESIGN_SUBSET, PLUGIN_CLIENT_EXPORTS } from "../src/lib/client-host/api.generated";
import { clientExtensionsQuery } from "../src/lib/query/client-extensions";
import { meQuery } from "../src/lib/query/shell";
import { isClientPluginFenced, postUiQuery } from "../src/lib/ui";
import { bodyOf, type Call, json, noContent, stubApi } from "./support/api";
import { FakeEventSource } from "./support/conversation";
import { pathname, resetNavigation } from "./support/navigation";
import { currentPageClient, ME, pageElement, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const BUILD = "b".repeat(64);
const item = (over: Partial<ClientExtensionItem> = {}): ClientExtensionItem => ({
  plugin: "fake-client",
  build: BUILD,
  entry: { url: `/api/v1/client/fake-client/${BUILD}/client.mjs`, integrity: "sha384-e" },
  styles: [],
  components: [{ id: "hud", slot: "conversation.properties.section" }],
  signInId: "sign-in-1",
  ...over,
});
const setOf = (...items: ClientExtensionItem[]): ClientExtensionsResponse => ({
  enabled: true,
  apiVersion: 1,
  items,
});
const Hud = () => null;
const ext = (over: Record<string, unknown> = {}) => ({
  default: {
    name: "fake-client",
    apiVersion: 1,
    components: { hud: { slot: "conversation.properties.section", render: Hud } },
    ...over,
  },
});

/** The registry as text: `plugin:status[components]`. */
function RegistryProbe() {
  const r = useClientRegistry();
  return (
    <output data-testid="registry">
      {Object.entries(r)
        .map(
          ([p, e]) => `${p}:${e.status}[${Object.keys(e.definition?.components ?? {}).join(",")}]`,
        )
        .join(" ")}
    </output>
  );
}
const registryText = () => screen.getByTestId("registry").textContent;

/** Draws the shell banner the host hands the frame (AppFrame passes it to the App Shell). */
function BannerProbe() {
  return <>{useShellBanner()}</>;
}

let controls: ClientHostControls | null = null;
function ControlsProbe() {
  controls = useClientHostControls();
  return null;
}

const REPORTS = "POST /api/v1/orgs/o1/ui/client/reports";
let calls: Call[] = [];
const reports = () => calls.filter((c) => `${c.method} ${c.url}` === REPORTS).map(bodyOf);

const host = (
  set: ClientExtensionsResponse | null,
  o: { safe?: boolean; children?: ReactNode } = {},
) => (
  <ClientHost set={set} safe={o.safe ?? false} scope="org" orgId="o1">
    <BannerProbe />
    <RegistryProbe />
    <ControlsProbe />
    {o.children}
  </ClientHost>
);

/** Lets the loads and the state updates they trigger settle. */
const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });

const realLoad = ClientHost.load;
const realNavigate = ClientHost.navigate;
const realReload = ClientHost.reload;
let navigate: ReturnType<typeof vi.fn>;
let reload: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetNavigation("/agents");
  window.history.replaceState(null, "", "/agents");
  sessionStorage.clear();
  calls = stubApi({ [REPORTS]: () => noContent() });
  navigate = vi.fn();
  ClientHost.navigate = navigate as unknown as typeof ClientHost.navigate;
  reload = vi.fn();
  ClientHost.reload = reload as unknown as typeof ClientHost.reload;
  controls = null;
  delete (globalThis as Record<string, unknown>).__CAPYBARA_CLIENT_HOST__;
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  // biome-ignore lint/suspicious/noDocumentCookie: reset the safe-mode session cookie
  document.cookie = "cap_safe_ui=; path=/; max-age=0";
  vi.useRealTimers();
  vi.unstubAllGlobals();
  ClientHost.load = realLoad;
  ClientHost.navigate = realNavigate;
  ClientHost.reload = realReload;
  for (const l of document.querySelectorAll('link[data-precedence="extensions"]')) l.remove();
});

describe("ClientHost", () => {
  it("the host global is set before the first import", async () => {
    let seen: Record<string, unknown> | undefined;
    ClientHost.load = vi.fn(async (url: string) => {
      seen = (globalThis as unknown as Record<string, Record<string, unknown> | undefined>)
        .__CAPYBARA_CLIENT_HOST__;
      expect(url).toBe(`/api/v1/client/fake-client/${BUILD}/client.mjs`);
      return ext();
    });
    renderPage(host(setOf(item())));
    await flush();
    expect(ClientHost.load).toHaveBeenCalledTimes(1);
    expect(seen).toBeDefined();
    expect(Object.keys(seen ?? {}).sort()).toEqual(
      ["apiVersion", "design", "jsxRuntime", "pluginClient", "react", "reactDom"].sort(),
    );
    expect(seen?.apiVersion).toBe(1);
    expect(typeof (seen as { react: { createElement?: unknown } }).react.createElement).toBe(
      "function",
    );
    expect(typeof (seen as { jsxRuntime: { jsx?: unknown } }).jsxRuntime.jsx).toBe("function");
    expect(typeof (seen as { reactDom: { createPortal?: unknown } }).reactDom.createPortal).toBe(
      "function",
    );
    // the plugin-client implementation provides exactly the package's runtime exports
    expect(Object.keys(seen?.pluginClient as object).sort()).toEqual([...PLUGIN_CLIENT_EXPORTS]);
    expect(Object.keys(seen?.design as object).sort()).toEqual([...DESIGN_SUBSET]);
    expect(registryText()).toBe("fake-client:ready[hud]");
    expect(reports()).toEqual([]);
  });

  it("entries load in plugin-name order, in parallel", async () => {
    const order: string[] = [];
    ClientHost.load = vi.fn((url: string) => {
      order.push(url.split("/")[4] ?? "");
      return new Promise<unknown>(() => {});
    });
    const z = item({
      plugin: "zeta",
      entry: { url: `/api/v1/client/zeta/${BUILD}/client.mjs`, integrity: "x" },
    });
    const a = item({
      plugin: "alpha",
      entry: { url: `/api/v1/client/alpha/${BUILD}/client.mjs`, integrity: "x" },
    });
    renderPage(host(setOf(z, a)));
    await flush();
    expect(order).toEqual(["alpha", "zeta"]);
    expect(registryText()).toBe("alpha:loading[] zeta:loading[]");
  });

  it("reports go to the admin route with the message cut to 500 characters", async () => {
    const adminCalls = stubApi({ "POST /api/v1/admin/ui/client/reports": () => noContent() });
    ClientHost.load = vi.fn(async () => {
      throw new Error("x".repeat(600));
    });
    renderPage(
      <ClientHost set={setOf(item())} safe={false} scope="admin" orgId={null}>
        <RegistryProbe />
      </ClientHost>,
    );
    await flush();
    expect(adminCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/v1/admin/ui/client/reports",
    ]);
    expect(bodyOf(adminCalls[0])).toEqual({
      plugin: "fake-client",
      build: BUILD,
      contribution: null,
      kind: "load",
      message: "x".repeat(500),
    });
  });

  it("a module whose name differs is not activated and reported once", async () => {
    ClientHost.load = vi.fn(async () => ext({ name: "other-plugin" }));
    const view = renderPage(host(setOf(item())));
    await flush();
    expect(registryText()).toBe("fake-client:failed[]");
    view.rerender(pageElement(host(setOf(item()))));
    await flush();
    expect(reports()).toEqual([
      {
        plugin: "fake-client",
        build: BUILD,
        contribution: null,
        kind: "load",
        message: expect.stringContaining("other-plugin"),
      },
    ]);
  });

  it("an unsupported apiVersion is reported with kind api", async () => {
    ClientHost.load = vi.fn(async () => ext({ apiVersion: 2 }));
    renderPage(host(setOf(item())));
    await flush();
    expect(registryText()).toBe("fake-client:failed[]");
    expect(reports()).toEqual([
      expect.objectContaining({ plugin: "fake-client", kind: "api", contribution: null }),
    ]);
  });

  it("a component bound to another slot is dropped", async () => {
    ClientHost.load = vi.fn(async () =>
      ext({
        components: {
          hud: { slot: "shell.brand", render: Hud },
          brand: { slot: "shell.brand", render: Hud },
          ok: { slot: "conversation.panel", render: Hud },
        },
      }),
    );
    renderPage(
      host(
        setOf(
          item({
            components: [
              { id: "hud", slot: "conversation.properties.section" },
              { id: "ok", slot: "conversation.panel" },
            ],
          }),
        ),
      ),
    );
    await flush();
    // `brand` is not listed for the viewer: left out silently; `hud` binds another slot
    expect(registryText()).toBe("fake-client:ready[ok]");
    expect(reports()).toEqual([expect.objectContaining({ contribution: "hud", kind: "api" })]);
  });

  it("a load that never resolves fails after 10 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    ClientHost.load = vi.fn(() => new Promise<unknown>(() => {}));
    renderPage(host(setOf(item())));
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(9_999);
    });
    await flush();
    expect(registryText()).toBe("fake-client:loading[]");
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flush();
    expect(registryText()).toBe("fake-client:failed[]");
    expect(reports()).toEqual([
      expect.objectContaining({ kind: "load", message: expect.stringContaining("10 s") }),
    ]);
  });

  it("three errors disable the plugin for the session", async () => {
    ClientHost.load = vi.fn(async () => ext());
    renderPage(host(setOf(item())));
    await flush();
    expect(registryText()).toBe("fake-client:ready[hud]");
    // one contribution's crash counts once per document, however many places draw it (the
    // brand in the rail and in the full sidebar)
    await act(async () => {
      for (let i = 0; i < 3; i++)
        controls?.reportError("fake-client", "hud", "render", new Error("boom"));
    });
    expect(registryText()).toBe("fake-client:ready[hud]");
    await act(async () => {
      controls?.reportError("fake-client", "side", "render", new Error("boom"));
    });
    expect(registryText()).toBe("fake-client:ready[hud]");
    expect(sessionStorage.getItem(DISABLED_KEY)).toBeNull();
    await act(async () => {
      controls?.reportError("fake-client", null, "event", new Error("bang"));
    });
    expect(registryText()).toBe("fake-client:disabled[]");
    expect(JSON.parse(sessionStorage.getItem(DISABLED_KEY) ?? "[]")).toEqual([
      `fake-client/${BUILD}`,
    ]);
    // one report per (contribution, kind), plus the budget's; the notice offers safe mode
    expect(reports().map((r) => (r as { kind: string }).kind)).toEqual([
      "render",
      "render",
      "event",
      "budget",
    ]);
    await screen.findByText(
      "The interface code of “fake-client” failed and is off for this session.",
    );
    fireEvent.click(screen.getByRole("button", { name: /Reload in safe mode/ }));
    expect(navigate).toHaveBeenCalledWith("/agents?safe-ui=1");
  });

  it("errors of no contribution (listeners, uncaught) each count", async () => {
    ClientHost.load = vi.fn(async () => ext());
    renderPage(host(setOf(item())));
    await flush();
    await act(async () => {
      for (let i = 0; i < 3; i++)
        controls?.reportError("fake-client", null, "event", new Error("bang"));
    });
    expect(registryText()).toBe("fake-client:disabled[]");
  });

  it("an uncaught error whose file is the plugin's build counts against it", async () => {
    ClientHost.load = vi.fn(async () => ext());
    renderPage(host(setOf(item())));
    await flush();
    await act(async () => {
      window.dispatchEvent(
        new ErrorEvent("error", {
          message: "kaput",
          error: new Error("kaput"),
          filename: `http://localhost:3000/api/v1/client/fake-client/${BUILD}/client.mjs`,
        }),
      );
      // someone else's error is not the plugin's
      window.dispatchEvent(
        new ErrorEvent("error", { message: "other", filename: "http://localhost:3000/_next/x.js" }),
      );
    });
    expect(reports()).toEqual([
      expect.objectContaining({ kind: "render", contribution: null, message: "kaput" }),
    ]);
  });

  it("a build switched off for the session is not imported; a new build is", async () => {
    sessionStorage.setItem(DISABLED_KEY, JSON.stringify([`fake-client/${BUILD}`]));
    ClientHost.load = vi.fn(async () => ext());
    renderPage(host(setOf(item())));
    await flush();
    expect(ClientHost.load).not.toHaveBeenCalled();
    expect(registryText()).toBe("fake-client:disabled[]");
    cleanup();
    const next = "c".repeat(64);
    renderPage(
      host(
        setOf(
          item({
            build: next,
            entry: { url: `/api/v1/client/fake-client/${next}/client.mjs`, integrity: "x" },
          }),
        ),
      ),
    );
    await flush();
    expect(ClientHost.load).toHaveBeenCalledTimes(1);
    expect(registryText()).toBe("fake-client:ready[hud]");
  });

  it("safe mode imports nothing", async () => {
    window.history.replaceState(null, "", "/agents?safe-ui=1&tab=x");
    ClientHost.load = vi.fn(async () => ext());
    const { container } = renderPage(host(setOf(item()), { safe: true }));
    await flush();
    expect(ClientHost.load).not.toHaveBeenCalled();
    expect((globalThis as Record<string, unknown>).__CAPYBARA_CLIENT_HOST__).toBeUndefined();
    expect(registryText()).toBe("");
    expect(container.querySelector('[data-part="safe-mode-banner"]')).not.toBeNull();
  });

  it("safe mode holds through a client navigation and a refresh; the exit ends it", async () => {
    // biome-ignore lint/suspicious/noDocumentCookie: the proxy's session cookie, as the browser holds it
    document.cookie = "cap_safe_ui=1; path=/";
    window.history.replaceState(null, "", "/agents?safe-ui=1&tab=x");
    ClientHost.load = vi.fn(async () => ext());
    const css = `/api/v1/client/fake-client/${BUILD}/styles/a.css`;
    const withStyle = setOf(item({ styles: [{ url: css, integrity: "x" }] }));
    const { container, rerender } = renderPage(host(withStyle, { safe: true }));
    await flush();
    // a client navigation (the URL loses the parameter), then a refresh whose layout render says
    // safe=false and hoists the plugin's stylesheet
    pathname.current = "/skills";
    window.history.pushState(null, "", "/skills");
    rerender(pageElement(host(withStyle, { safe: false })));
    const sheet = document.createElement("link");
    sheet.rel = "stylesheet";
    sheet.href = css;
    sheet.setAttribute("data-precedence", "extensions");
    document.head.append(sheet);
    await flush();
    expect(sheet.disabled).toBe(true);
    expect(ClientHost.load).not.toHaveBeenCalled();
    expect(container.querySelector('[data-part="safe-mode-banner"]')).not.toBeNull();
    // and no document load across the boundary (it would end safe mode)
    pathname.current = "/admin";
    window.history.pushState(null, "", "/admin");
    rerender(pageElement(host(withStyle, { safe: false })));
    expect(navigate).not.toHaveBeenCalled();
    // the exit loads the page with safe-ui=0: the proxy clears the (HttpOnly) session cookie
    window.history.replaceState(null, "", "/skills?safe-ui=1&tab=x");
    fireEvent.click(screen.getByRole("button", { name: "Exit safe mode" }));
    expect(navigate).toHaveBeenCalledWith("/skills?safe-ui=0&tab=x");
    sheet.remove();
  });

  it("a stylesheet of a build outside the document's set never applies", async () => {
    ClientHost.load = vi.fn(async () => ext());
    const oldCss = `/api/v1/client/fake-client/${BUILD}/styles/a.css`;
    const next = "e".repeat(64);
    const newCss = `/api/v1/client/fake-client/${next}/styles/a.css`;
    const sheet = (href: string) => {
      const l = document.createElement("link");
      l.rel = "stylesheet";
      l.href = href;
      l.setAttribute("data-precedence", "extensions");
      document.head.append(l);
      return l;
    };
    const old = sheet(oldCss);
    const view = renderPage(host(setOf(item({ styles: [{ url: oldCss, integrity: "x" }] }))));
    await flush();
    expect(old.disabled).toBe(false);
    // the plugin upgraded: a refresh lists and hoists the new build's sheet
    const upgraded = item({
      build: next,
      entry: { url: `/api/v1/client/fake-client/${next}/client.mjs`, integrity: "y" },
      styles: [{ url: newCss, integrity: "y" }],
    });
    view.rerender(pageElement(host(setOf(upgraded))));
    const fresh = sheet(newCss);
    await flush();
    // the new build never applies in this document; the old one keeps running until the person
    // takes the offered reload (an upgrade is not a kill: no forced reload)
    expect([old.disabled, fresh.disabled]).toEqual([false, true]);
    expect(reload).not.toHaveBeenCalled();
    expect(ClientHost.load).toHaveBeenCalledTimes(1);
  });

  it("client code added to the live set offers one reload notice", async () => {
    ClientHost.load = vi.fn(async () => ext());
    const view = renderPage(host(setOf()));
    await flush();
    expect(screen.queryByText(en.clientExtensions.changed)).toBeNull();
    // the org admin turned a client plugin on: the next shell read lists it
    view.rerender(pageElement(host(setOf(item()))));
    await flush();
    expect(await screen.findByText(en.clientExtensions.changed)).toBeTruthy();
    // nothing is imported into this document: the new code waits for a document load
    expect(ClientHost.load).not.toHaveBeenCalled();
    expect(registryText()).toBe("");
    // the same set read again: still one notice
    view.rerender(pageElement(host(setOf(item()))));
    await flush();
    expect(screen.getAllByText(en.clientExtensions.changed)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: en.clientExtensions.reload }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a withdrawal or an upgrade offers the update notice, a new plugin the changed one; nothing is forced", async () => {
    ClientHost.load = vi.fn(async () => ext());
    const view = renderPage(host(setOf(item())));
    await flush();
    // a plugin without code (components only, no entry or stylesheet) carries nothing to load
    view.rerender(pageElement(host(setOf(item(), item({ plugin: "bare", entry: null })))));
    await flush();
    expect(screen.queryByText(en.clientExtensions.changed)).toBeNull();
    expect(screen.queryByText(en.clientExtensions.stale)).toBeNull();
    // another plugin's new code: the "client set changed" notice
    const other = item({
      plugin: "other",
      build: "f".repeat(64),
      entry: { url: `/api/v1/client/other/${"f".repeat(64)}/client.mjs`, integrity: "o" },
    });
    view.rerender(pageElement(host(setOf(item(), other))));
    expect(await screen.findByText(en.clientExtensions.changed)).toBeTruthy();
    // an upgrade: the running build is no longer served (not killed): the update notice
    const next = "e".repeat(64);
    view.rerender(
      pageElement(
        host(
          setOf(
            item({
              build: next,
              entry: { url: `/api/v1/client/fake-client/${next}/client.mjs`, integrity: "y" },
            }),
            other,
          ),
        ),
      ),
    );
    expect(await screen.findByText(en.clientExtensions.stale)).toBeTruthy();
    // a reload is offered, never forced; the old build keeps rendering until then
    expect(reload).not.toHaveBeenCalled();
    expect(registryText()).toBe("fake-client:ready[hud]");
  });

  it("safe mode offers no reload notice", async () => {
    const view = renderPage(host(setOf(), { safe: true }));
    await flush();
    view.rerender(pageElement(host(setOf(item()), { safe: true })));
    await flush();
    expect(screen.queryByText(en.clientExtensions.changed)).toBeNull();
  });

  it("the root keeps its children mounted when the source changes without a document load", async () => {
    let mounts = 0;
    const Child = () => {
      useEffect(() => {
        mounts++;
      }, []);
      return null;
    };
    const client = testQueryClient();
    client.setQueryData(clientExtensionsQuery("o1").queryKey, setOf());
    const root = (source: Parameters<typeof ClientHostRoot>[0]["source"]) => (
      <ClientHostRoot source={source} safe={false} hostReady>
        <RegistryProbe />
        <Child />
      </ClientHostRoot>
    );
    const view = renderPage(root({ kind: "org", orgId: "o1" }), { client });
    await flush();
    expect(currentPageClient()).toBe(client);
    // a workspace document without client code, client-navigated into the console, then a
    // `router.refresh()`: the layout renders the source `none`
    pathname.current = "/admin";
    view.rerender(pageElement(root({ kind: "none", orgId: "o1" })));
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    expect(mounts).toBe(1);
  });

  it("safe mode shows no banner when the viewer has no client code", async () => {
    const { container } = renderPage(host(setOf(), { safe: true }));
    await flush();
    expect(container.querySelector('[data-part="safe-mode-banner"]')).toBeNull();
  });

  it("a router push to /admin with a loaded set becomes location.assign", async () => {
    ClientHost.load = vi.fn(async () => ext());
    const view = renderPage(host(setOf(item())));
    await flush();
    // a link click across the boundary never reaches the router
    const a = document.createElement("a");
    a.href = "/admin/accounts?q=1";
    document.body.append(a);
    const routed = vi.fn();
    document.body.addEventListener("click", routed);
    fireEvent.click(a);
    expect(navigate).toHaveBeenCalledWith("/admin/accounts?q=1");
    expect(routed).not.toHaveBeenCalled();
    a.remove();
    // a programmatic push (or Back) is caught when the path changes: before the document load,
    // in the same layout effect, the plugin's stylesheets go off and its components unmount, so
    // the admin console never shows under org plugin code
    navigate.mockClear();
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "/api/v1/client/fake-client/x/styles/a.css";
    css.setAttribute("data-precedence", "extensions");
    document.head.append(css);
    let atNavigate: [string | null, boolean] | null = null;
    navigate.mockImplementation(() => {
      atNavigate = [registryText(), css.disabled];
    });
    window.history.pushState(null, "", "/admin");
    pathname.current = "/admin";
    view.rerender(pageElement(host(setOf(item()))));
    expect(navigate).toHaveBeenCalledWith("/admin");
    expect(atNavigate?.[1]).toBe(true);
    expect(registryText()).toBe("fake-client:disabled[]");
    document.body.removeEventListener("click", routed);
  });

  it("within the workspace, or without loaded code into the console, the router keeps the navigation", async () => {
    const view = renderPage(host(setOf()));
    await flush();
    pathname.current = "/skills";
    view.rerender(pageElement(host(setOf())));
    pathname.current = "/admin";
    view.rerender(pageElement(host(setOf())));
    expect(navigate).not.toHaveBeenCalled();
    // into a platform page that may carry client code, a document load
    pathname.current = "/admin/p/fake-client/console";
    view.rerender(pageElement(host(setOf())));
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("a plugin dropped from the set has its stylesheet disabled", async () => {
    const sheet = (href: string) => {
      const l = document.createElement("link");
      l.rel = "stylesheet";
      l.href = href;
      l.setAttribute("data-precedence", "extensions");
      document.head.append(l);
      return l;
    };
    const aUrl = `/api/v1/client/alpha/${BUILD}/styles/a.css`;
    const bUrl = `/api/v1/client/beta/${BUILD}/styles/b.css`;
    const la = sheet(aUrl);
    const lb = sheet(bUrl);
    const a = item({ plugin: "alpha", entry: null, styles: [{ url: aUrl, integrity: "x" }] });
    const b = item({ plugin: "beta", entry: null, styles: [{ url: bUrl, integrity: "y" }] });
    const view = renderPage(host(setOf(a, b)));
    await flush();
    expect([la.disabled, lb.disabled]).toEqual([false, false]);
    expect(registryText()).toBe("alpha:ready[] beta:ready[]");
    view.rerender(pageElement(host(setOf(a))));
    await flush();
    expect([la.disabled, lb.disabled]).toEqual([false, true]);
    expect(registryText()).toBe("alpha:ready[] beta:disabled[]");
  });

  it("a plugin's events listeners get client events; a throw counts as an error", async () => {
    const seen: unknown[] = [];
    ClientHost.load = vi.fn(async () =>
      ext({
        events: {
          "run.started": (
            e: CapybaraEvent,
            api: { assetUrl(p: string): string; locale: string; signIn: { id: string } },
          ) => seen.push([e.type, api.locale, api.assetUrl("sfx/boot.ogg"), api.signIn.id]),
          "run.failed": () => {
            throw new Error("listener broke");
          },
        },
      }),
    );
    const view = renderPage(host(setOf(item())));
    await flush();
    const base = { conversationId: "c1", seq: 1, at: "2026-11-09T00:00:00Z" };
    await act(async () => {
      emitClientEvent({ type: "run.started", ...base });
      emitClientEvent({ type: "run.failed", code: "x", ...base });
    });
    await flush();
    expect(seen).toEqual([
      ["run.started", "en", `/api/v1/client/fake-client/${BUILD}/assets/sfx/boot.ogg`, "sign-in-1"],
    ]);
    expect(reports()).toEqual([
      expect.objectContaining({ kind: "event", message: "listener broke" }),
    ]);
    // a plugin no longer listed stops receiving events
    view.rerender(pageElement(host(setOf())));
    await flush();
    await act(async () => {
      emitClientEvent({ type: "run.started", ...base });
    });
    await flush();
    expect(seen).toHaveLength(1);
  });

  it("a component's host api follows the run state, the sign-in and client events; the hooks read it", async () => {
    ClientHost.load = vi.fn(async () => ext());
    const events: string[] = [];
    let api: ReturnType<typeof useHostServices> | null = null;
    function Component() {
      const services = useHostServices("fake-client", "hud");
      api = services;
      const value: HostContextValue = {
        plugin: "fake-client",
        contribution: "hud",
        slot: "conversation.properties.section",
        args: {},
        api: {
          ...services,
          view: { view: null, status: "loading", retry: () => {} },
          action: async () => ({}),
          query: () => ({ data: undefined, status: "loading", refetch: () => {} }),
          pageParams: {},
          navigate: () => {},
        },
      };
      return (
        <HostContext.Provider value={value}>
          <Inner />
        </HostContext.Provider>
      );
    }
    function Inner() {
      const h = PLUGIN_CLIENT as Record<string, (...a: unknown[]) => unknown>;
      const run = h.useRunState?.() as { state: string; conversationId: string | null };
      const access = h.useAccess?.() as { role: string; atLeast(r: string): boolean };
      const signIn = h.useSignIn?.() as { id: string };
      h.useCapybaraEvents?.((e: CapybaraEvent) => events.push(e.type), ["tool.started"]);
      useContext(HostContext);
      return (
        <output data-testid="hooks">{`${run.state}:${run.conversationId} ${access.role} ${access.atLeast("admin")} ${signIn.id}`}</output>
      );
    }
    function Publisher({ state }: { state: "running" | "idle" }) {
      usePublishRunState("c9", state);
      return null;
    }
    const tree = (state: "running" | "idle") =>
      host(setOf(item()), {
        children: (
          <RunStateProvider>
            <Publisher state={state} />
            <Component />
          </RunStateProvider>
        ),
      });
    const client = testQueryClient();
    client.setQueryData(meQuery().queryKey, ME);
    const view = renderPage(tree("idle"), { client });
    await flush();
    expect(screen.getByTestId("hooks").textContent).toBe("idle:c9 owner true sign-in-1");
    view.rerender(pageElement(tree("running")));
    expect(screen.getByTestId("hooks").textContent).toBe("running:c9 owner true sign-in-1");
    expect(api).not.toBeNull();
    const base = { conversationId: "c9", seq: 2, at: "2026-11-09T00:00:00Z" };
    await act(async () => {
      emitClientEvent({ type: "tool.started", callId: "k", tool: "Bash", ...base });
      emitClientEvent({ type: "run.started", ...base });
    });
    await flush();
    expect(events).toEqual(["tool.started"]);
  });

  it("binds named avatars to the calling plugin and never looks up another plugin's key", async () => {
    ClientHost.load = vi.fn(async () => ext());
    const Mark = PLUGIN_CLIENT.Avatar as ComponentType<{
      value: { pluginIcon: string };
      name: string;
      size: 24;
    }>;
    function Component() {
      const services = useHostServices("fake-client", "hud");
      const context: HostContextValue = {
        plugin: "fake-client",
        contribution: "hud",
        slot: "conversation.properties.section",
        args: {},
        api: {
          ...services,
          view: { view: null, status: "loading", retry: () => {} },
          action: async () => ({}),
          query: () => ({ data: undefined, status: "loading", refetch: () => {} }),
          pageParams: {},
          navigate: () => {},
        },
      };
      return (
        <HostContext.Provider value={context}>
          {["shared", "private", "../other", "constructor"].map((key) => (
            <Mark key={key} value={{ pluginIcon: key }} name="Tool" size={24} />
          ))}
        </HostContext.Provider>
      );
    }
    const a = item({ icons: { shared: { light: "/own.svg" } } });
    const b = item({
      plugin: "other",
      entry: null,
      icons: { shared: { light: "/other.svg" }, private: { light: "/private.svg" } },
    });
    const view = renderPage(
      host(setOf(a, b), {
        children: (
          <RunStateProvider>
            <Component />
          </RunStateProvider>
        ),
      }),
    );
    await flush();
    expect(
      [...view.container.querySelectorAll("img")].map((img) => img.getAttribute("src")),
    ).toEqual(["/own.svg"]);
  });

  it("each plugin gets its own sign-in id, in its components and its listeners", async () => {
    const heard: string[] = [];
    ClientHost.load = vi.fn(async (url: string) => {
      const plugin = url.includes("/alpha/") ? "alpha" : "beta";
      return ext({
        name: plugin,
        components: {},
        events: {
          "run.started": (_e: CapybaraEvent, api: { signIn: { id: string } }) =>
            heard.push(`${plugin}:${api.signIn.id}`),
        },
      });
    });
    function Ids() {
      const a = useHostServices("alpha", null).signIn.id;
      const b = useHostServices("beta", null).signIn.id;
      return <output data-testid="ids">{`${a} ${b}`}</output>;
    }
    const entry = (plugin: string) => ({
      url: `/api/v1/client/${plugin}/${BUILD}/client.mjs`,
      integrity: "sha384-e",
    });
    const a = item({ plugin: "alpha", entry: entry("alpha"), components: [], signInId: "id-a" });
    const b = item({ plugin: "beta", entry: entry("beta"), components: [], signInId: "id-b" });
    renderPage(host(setOf(a, b), { children: <Ids /> }));
    await flush();
    expect(screen.getByTestId("ids").textContent).toBe("id-a id-b");
    await act(async () => {
      emitClientEvent({
        type: "run.started",
        conversationId: "c1",
        seq: 1,
        at: "2026-11-10T00:00:00Z",
      });
    });
    await flush();
    expect(heard.sort()).toEqual(["alpha:id-a", "beta:id-b"]);
  });

  it("the hooks throw outside a host-rendered component", () => {
    const h = PLUGIN_CLIENT as Record<string, () => unknown>;
    function Outside() {
      h.useRunState?.();
      return null;
    }
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderPage(<Outside />)).toThrow(/useRunState\(\) can only be used/);
    spy.mockRestore();
  });
});

describe("the error boundaries", () => {
  it("the route-level error page offers a reload in safe mode", async () => {
    const { ErrorFrame } = await import("../src/components/ErrorFrame");
    renderPage(<ErrorFrame reset={() => {}} safeReload />);
    expect(screen.getByRole("button", { name: "Reload in safe mode" })).toBeTruthy();
    cleanup();
    renderPage(<ErrorFrame reset={() => {}} />);
    expect(screen.queryByRole("button", { name: "Reload in safe mode" })).toBeNull();
  });
});

// Last in the file: a kill fences its plugin's bridge for the rest of the document.
describe("the browser kill switch", () => {
  const ORG_STREAM = "/api/v1/orgs/o1/ui/stream";
  const streamOf = (url: string) => FakeEventSource.instances.find((e) => e.url === url);
  const kill = (over: Record<string, unknown> = {}) => ({
    plugin: "fake-client",
    sha512: "f".repeat(128),
    generation: 2,
    builds: [BUILD],
    ...over,
  });

  it("the document's UI calls name the build the page runs", async () => {
    const hdr = item({ plugin: "hdr", build: "d".repeat(64) });
    calls = stubApi({
      [REPORTS]: () => noContent(),
      "POST /api/v1/orgs/o1/ui/query/hdr/board": () => json(200, { data: null }),
      "POST /api/v1/orgs/o1/ui/query/other/board": () => json(200, { data: null }),
    });
    renderPage(host(setOf(hdr)));
    await flush();
    await postUiQuery("o1", "hdr", "board", { query: "q", locale: "en" });
    await postUiQuery("o1", "other", "board", { query: "q", locale: "en" });
    const sent = (plugin: string) =>
      calls
        .find((c) => c.url.includes(`/query/${plugin}/`))
        ?.headers.get("x-capybara-client-build");
    expect(sent("hdr")).toBe("d".repeat(64));
    expect(sent("other")).toBeNull();
  });

  /** What the kernel's shell read serves now (the tests change it as the kill happens). */
  let served: ClientExtensionsResponse = setOf(item());
  /** The workspace root over the query cache, the kernel serving {@link served}. */
  const rootServing = async (now: ClientExtensionsResponse) => {
    ClientHost.load = vi.fn(async () => ext());
    served = now;
    calls = stubApi({
      [REPORTS]: () => noContent(),
      "GET /api/v1/orgs/o1/ui/client": () => json(200, served),
    });
    const client = testQueryClient();
    client.setQueryData(clientExtensionsQuery("o1").queryKey, setOf(item()));
    renderPage(
      <ClientHostRoot source={{ kind: "org", orgId: "o1" }} safe={false} hostReady>
        <RegistryProbe />
      </ClientHostRoot>,
      { client },
    );
    await flush();
    expect(registryText()).toBe("fake-client:ready[hud]");
    const es = streamOf(ORG_STREAM);
    expect(es).toBeDefined();
    return es as FakeEventSource;
  };
  const setReads = () => calls.filter((c) => c.url === "/api/v1/orgs/o1/ui/client").length;

  it("a refused bridge call of a document plugin re-reads the set at once", async () => {
    const es = await rootServing(setOf(item()));
    act(() => es.emit("open"));
    await flush();
    served = { ...setOf(), killed: [BUILD] };
    calls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push({ url, method: "GET", body: undefined, headers: new Headers() });
        return url.endsWith("/ui/client")
          ? json(200, served)
          : json(404, { error: { code: "ui.query_not_found", message: "not found" } });
      }),
    );
    await expect(
      postUiQuery("o1", "fake-client", "hud", { query: "q", locale: "en" }),
    ).rejects.toMatchObject({ code: "ui.query_not_found" });
    await flush();
    // the refusal re-read the set, which names the build killed: it stops and reloads
    expect(setReads()).toBe(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a kill missed while superseded: back in view, the reconnect's set read stops and reloads", async () => {
    const es = await rootServing(setOf(item()));
    act(() => es.emit("open"));
    await flush();
    // superseded by another tab: the stream waits for the page to return to view, and the kill
    // happens meanwhile (its frame never reaches this page)
    act(() => es.emit("closed", { reason: "superseded" }));
    served = { ...setOf(), killed: [BUILD] };
    await flush();
    expect(reload).not.toHaveBeenCalled();
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    const again = FakeEventSource.instances.at(-1);
    expect(again).not.toBe(es);
    act(() => again?.emit("open"));
    await flush();
    expect(setReads()).toBeGreaterThanOrEqual(1);
    expect(registryText()).toBe("fake-client:disabled[]");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a kill missed while disconnected: the reconnect's set read stops and reloads", async () => {
    const es = await rootServing(setOf(item()));
    act(() => es.emit("open"));
    await flush();
    expect(reload).not.toHaveBeenCalled();
    served = { ...setOf(), killed: [BUILD] };
    act(() => es.emit("open"));
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a build only no longer served (not killed): the reconnect's read offers the reload, never forces it", async () => {
    const es = await rootServing(setOf(item()));
    act(() => es.emit("open"));
    await flush();
    served = setOf();
    act(() => es.emit("open"));
    await flush();
    expect(await screen.findByText(en.clientExtensions.stale)).toBeTruthy();
    expect(reload).not.toHaveBeenCalled();
  });

  it("rechecks on loss and on replacement open, then handles a kill", async () => {
    const es = await rootServing(setOf(item()));
    const reads = setReads();
    act(() => es.giveUp());
    await flush();
    expect(setReads()).toBe(reads + 1);
    act(() => window.dispatchEvent(new Event("online")));
    const replacement = FakeEventSource.instances.at(-1);
    expect(replacement).not.toBe(es);
    act(() => replacement?.emit("open"));
    await flush();
    expect(setReads()).toBe(reads + 2);
    act(() => replacement?.emit("client-kill", kill()));
    expect(reload).toHaveBeenCalledOnce();
  });

  it("checks for missed kills even while the loss check is still pending", async () => {
    const es = await rootServing(setOf(item()));
    let complete!: (answer: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    let first = true;
    calls = stubApi({
      "GET /api/v1/orgs/o1/ui/client": () => {
        if (!first) return json(200, { ...setOf(), killed: [BUILD] });
        first = false;
        return pending;
      },
    });
    act(() => es.giveUp());
    expect(setReads()).toBe(1);
    act(() => window.dispatchEvent(new Event("online")));
    act(() => FakeEventSource.instances.at(-1)?.emit("open"));
    await flush();
    expect(setReads()).toBe(2);
    expect(reload).toHaveBeenCalledOnce();
    complete(json(200, setOf(item())));
    await flush();
    expect(registryText()).toBe("fake-client:disabled[]");
  });

  it("rechecks a terminal server error without restarting the stream on return", async () => {
    const es = await rootServing(setOf(item()));
    const reads = setReads();
    act(() => es.emit("error", { code: "auth.session_revoked" }));
    await flush();
    expect(setReads()).toBe(reads + 1);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await flush();
    expect(FakeEventSource.instances.at(-1)).toBe(es);
    expect(setReads()).toBe(reads + 2);
  });

  it("a stream that ends re-reads the set and subscribes again back in view", async () => {
    const es = await rootServing(setOf(item()));
    const reads = setReads();
    act(() => es.giveUp());
    await flush();
    expect(setReads()).toBe(reads + 1);
    const before = FakeEventSource.instances.length;
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await flush();
    expect(FakeEventSource.instances.length).toBe(before + 1);
    // the build is still served: nothing stops
    expect(reload).not.toHaveBeenCalled();
  });

  it("a page restored from the back-forward cache re-reads the set", async () => {
    await rootServing(setOf(item()));
    served = { ...setOf(), killed: [BUILD] };
    act(() => {
      const e = new Event("pageshow") as Event & { persisted: boolean };
      Object.defineProperty(e, "persisted", { value: true });
      window.dispatchEvent(e);
    });
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a kill of a build the document runs stops the plugin, fences its bridge and reloads", async () => {
    ClientHost.load = vi.fn(async () => ext());
    const sheet = document.createElement("link");
    sheet.rel = "stylesheet";
    sheet.dataset.precedence = "extensions";
    sheet.setAttribute("href", "/api/v1/client/fake-client/b/styles/a.css");
    document.head.append(sheet);
    const styled = item({
      styles: [{ url: "/api/v1/client/fake-client/b/styles/a.css", integrity: "sha384-s" }],
    });
    renderPage(host(setOf(styled)));
    await flush();
    expect(registryText()).toBe("fake-client:ready[hud]");
    const es = streamOf(ORG_STREAM);
    expect(es).toBeDefined();

    act(() => es?.emit("client-kill", kill()));
    await flush();
    expect(registryText()).toBe("fake-client:disabled[]");
    expect(sheet.disabled).toBe(true);
    expect(isClientPluginFenced("fake-client")).toBe(true);
    await expect(
      postUiQuery("o1", "fake-client", "hud", { query: "q", locale: "en" }),
    ).rejects.toMatchObject({
      code: "ui.not_found",
    });
    expect(reload).toHaveBeenCalledTimes(1);
    // a second frame of the same kill reloads once only
    act(() => es?.emit("client-kill", kill()));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("stops each withdrawn plugin while the first document reload is pending", async () => {
    const client = (plugin: string, build: string) => {
      const root = `/api/v1/client/${plugin}/${build}`;
      const sheet = document.createElement("link");
      sheet.rel = "stylesheet";
      sheet.dataset.precedence = "extensions";
      sheet.setAttribute("href", `${root}/style.css`);
      document.head.append(sheet);
      const row = item({
        plugin,
        build,
        entry: { url: `${root}/client.mjs`, integrity: "sha384-e" },
        styles: [{ url: `${root}/style.css`, integrity: "sha384-s" }],
      });
      const check = (disabled: boolean) => {
        expect(isClientPluginFenced(plugin)).toBe(disabled);
        expect(sheet.disabled).toBe(disabled);
        expect(registryText()).toContain(`${plugin}:${disabled ? "disabled[]" : "ready[hud]"}`);
      };
      return { row, check };
    };
    const a = client("withdraw-a", "a".repeat(64));
    const b = client("withdraw-b", "b".repeat(64));
    ClientHost.load = vi.fn(async (url: string) => ext({ name: url.split("/")[4] }));
    renderPage(host(setOf(a.row, b.row)));
    await flush();
    const stream = streamOf(ORG_STREAM);
    if (!stream) throw new Error("Missing host stream");
    const withdraw = ({ plugin, build }: ClientExtensionItem) =>
      stream.emit("client-kill", kill({ plugin, builds: [build] }));

    a.check(false);
    b.check(false);
    act(() => {
      withdraw(a.row);
      withdraw(a.row);
    });
    a.check(true);
    b.check(false);
    expect(reload).toHaveBeenCalledTimes(1);

    act(() => {
      withdraw(b.row);
      withdraw(a.row);
      withdraw(b.row);
    });
    a.check(true);
    b.check(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a kill of another build or another plugin changes nothing", async () => {
    ClientHost.load = vi.fn(async () => ext());
    renderPage(host(setOf(item())));
    await flush();
    const es = streamOf(ORG_STREAM);
    act(() => es?.emit("client-kill", kill({ builds: ["c".repeat(64)] })));
    act(() => es?.emit("client-kill", kill({ plugin: "other" })));
    act(() => es?.emit("client-kill", { plugin: "fake-client" }));
    await flush();
    expect(registryText()).toBe("fake-client:ready[hud]");
    expect(reload).not.toHaveBeenCalled();
  });

  it("the stream's open and each reconnect re-read the client set", async () => {
    ClientHost.load = vi.fn(async () => ext());
    const qc = testQueryClient();
    qc.setQueryData(clientExtensionsQuery("o1").queryKey, setOf(item()));
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    renderPage(host(setOf(item())), { client: qc });
    await flush();
    const es = streamOf(ORG_STREAM);
    act(() => es?.emit("open"));
    act(() => es?.emit("open"));
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it("a document without client code holds no stream", async () => {
    renderPage(host(setOf()));
    await flush();
    expect(streamOf(ORG_STREAM)).toBeUndefined();
  });
});
