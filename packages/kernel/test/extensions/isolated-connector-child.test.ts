import { randomBytes } from "node:crypto";
import {
  type Connector,
  type ConnectorOpenArgs,
  type ConnectorSession,
  credentialOrigin,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import { startFakeOAuthServer } from "@capybara-hq/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ChildConnectorSessions,
  type ConnectorCallback,
} from "../../src/extensions/isolated/child-connector.js";
import {
  CONNECTOR_CALLBACKS,
  CONNECTOR_PAGE_BYTES,
  CONNECTOR_SESSION_MAX_MS,
} from "../../src/extensions/isolated/codecs/connector.js";
import {
  type ConnectorSend,
  isolatedConnector,
} from "../../src/extensions/isolated/connector-adapter.js";
import type {
  IsolatedConnectorCallScope,
  IsolatedSessionLease,
} from "../../src/extensions/isolated/lanes.js";
import { ConnectorReferences, connectorAuth } from "../../src/tools/connector-references.js";

// The child's connector sessions (plan task 3.2d) and the kernel's session facade, wired directly:
// `send` runs the child's handler as the lane would run one invocation, and a child callback reaches
// the kernel only through the call scope of the invocation running when it is made.

type Handler = (args: unknown[], signal: AbortSignal) => unknown;

const ORG = "org-a";
const reference = () => `ccr_${randomBytes(32).toString("base64url")}`;

interface Script {
  tools: () => ToolSpec[] | Promise<ToolSpec[]>;
  opened: ConnectorOpenArgs[];
  closed: number;
}

/** A scripted connector: records its open args, lists `script.tools()`, calls `auth()` per call. */
function scripted(script: Script): Connector {
  return {
    kind: "scripted",
    endpointSchema: z.object({ url: credentialOrigin(z.url()) }),
    async open(args) {
      script.opened.push(args);
      await args.auth();
      const session: ConnectorSession = {
        listTools: async () => script.tools(),
        callTool: async (name) => {
          const { secretRef } = await args.auth();
          return { content: [{ type: "text", text: `${name} ${secretRef?.slice(0, 4)}` }] };
        },
        async close() {
          script.closed++;
        },
      };
      return session;
    },
  };
}

/** One lane's child sessions; `invoke` runs a handler as one invocation with its call scope. */
function lane(name: string, orgId: string | undefined, mode = "org") {
  let current: { call?: IsolatedConnectorCallScope; signal: AbortSignal } | undefined;
  const callback: ConnectorCallback = async (id, payload) => {
    // the child runtime's broker: only inside an invocation, as a call of that invocation
    const scope = current;
    if (!scope?.call) throw new Error("The capability is unavailable outside an invocation");
    return scope.call.callback(id, payload, scope.signal);
  };
  const sessions = new ChildConnectorSessions(() => ({ lane: name, orgId, mode }), callback);
  const handlers = new Map<string, Handler>();
  return {
    sessions,
    register(connector: Connector) {
      const { descriptor, handlers: list } = sessions.register(connector);
      for (const [id, handler] of list) handlers.set(id, handler);
      return descriptor;
    },
    async invoke(id: string, request: unknown, call?: IsolatedConnectorCallScope) {
      const handler = handlers.get(id);
      if (!handler) throw new Error(`no handler ${id}`);
      const controller = new AbortController();
      const previous = current;
      current = { ...(call && { call }), signal: controller.signal };
      try {
        // what crosses is JSON
        return await handler([JSON.parse(JSON.stringify(request))], controller.signal);
      } finally {
        current = previous;
        controller.abort();
      }
    },
  };
}

function lease(): IsolatedSessionLease & { released: number } {
  const ended = new AbortController();
  const out = {
    orgId: ORG,
    signal: ended.signal,
    deadline: performance.now() + 60_000,
    released: 0,
    release() {
      out.released++;
      ended.abort();
    },
  };
  return out;
}

/** The kernel facade over one lane, recording each call's scope and request. */
function facade(child: ReturnType<typeof lane>, connector: Connector) {
  const descriptor = child.register(connector);
  const sent: { method: string; request: Record<string, unknown>; call?: unknown }[] = [];
  const leases: ReturnType<typeof lease>[] = [];
  const send: ConnectorSend = async (method, request, options) => {
    sent.push({ method, request, call: options.call });
    if ("open" in options.pin) {
      const admitted = lease();
      leases.push(admitted);
      options.pin.open(admitted);
    }
    return child.invoke(CONNECTOR_CALLBACKS[method], request, options.call);
  };
  const kernel = isolatedConnector({
    kind: descriptor.connectorKind,
    endpointSchema: z.object({ url: z.string() }),
    endpointJsonSchema: descriptor.endpointSchema,
    inspect: descriptor.inspect,
    send,
  });
  return { kernel, sent, leases };
}

function openArgs(
  auth: ConnectorOpenArgs["auth"] = async () => ({ secretRef: reference() as never }),
) {
  return {
    endpoint: { url: "https://api.example.com/mcp" },
    orgId: ORG,
    signal: new AbortController().signal,
    auth,
    onUnauthorized: async () => {},
  } satisfies ConnectorOpenArgs;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("child connector sessions", () => {
  it("keeps a registry per lane: a handle is refused on another lane and for another org", async () => {
    const script: Script = { tools: () => [], opened: [], closed: 0 };
    const a = lane("lane-a", ORG);
    const b = lane("lane-b", ORG);
    const { kernel } = facade(a, scripted(script));
    b.register(scripted(script));
    await kernel.open(openArgs());
    const opened = a.sessions.size;
    expect(opened).toBe(1);
    const reply = (await a.invoke(
      CONNECTOR_CALLBACKS.open,
      {
        orgId: ORG,
        endpoint: { url: "https://api.example.com/mcp" },
        callbacks: { auth: reference().slice(4), unauthorized: reference().slice(4) },
      },
      { callback: async () => ({}), owns: () => false, reaches: () => false, refused: () => {} },
    )) as { handle: string };
    const handle = reply.handle;
    // the same handle on another lane is unknown there
    await expect(
      b.invoke(CONNECTOR_CALLBACKS.list, { orgId: ORG, handle, list: "tools" }),
    ).rejects.toMatchObject({ code: "refused" });
    // on its own lane for another org: refused
    await expect(
      a.invoke(CONNECTOR_CALLBACKS.list, { orgId: "org-b", handle, list: "tools" }),
    ).rejects.toMatchObject({ code: "refused" });
    // a forged handle: unknown (well formed) or invalid (malformed)
    await expect(
      a.invoke(CONNECTOR_CALLBACKS.list, {
        orgId: ORG,
        handle: randomBytes(32).toString("base64url"),
        list: "tools",
      }),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      a.invoke(CONNECTOR_CALLBACKS.list, { orgId: ORG, handle: "not-a-handle", list: "tools" }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      a.invoke(CONNECTOR_CALLBACKS.list, { orgId: ORG, handle, list: "tools" }),
    ).resolves.toEqual({ items: [] });
  });

  it("opens nothing outside an org lane of the call's org", async () => {
    const script: Script = { tools: () => [], opened: [], closed: 0 };
    for (const child of [lane("lane-r", undefined, "registration"), lane("lane-o", "org-b")]) {
      const { kernel } = facade(child, scripted(script));
      await expect(kernel.open(openArgs())).rejects.toMatchObject({ code: "refused" });
    }
    expect(script.opened).toEqual([]);
  });

  it("accepts a callback ID only within its own session's live call", async () => {
    const script: Script = { tools: () => [], opened: [], closed: 0 };
    const child = lane("lane-a", ORG);
    const { kernel, sent } = facade(child, scripted(script));
    const first = await kernel.open(openArgs());
    await kernel.open(openArgs());
    const opens = sent.filter((entry) => entry.method === "open");
    const idsA = opens[0]?.request.callbacks as Record<string, string>;
    const idsB = opens[1]?.request.callbacks as Record<string, string>;
    // during a call of session A, its own auth works
    const result = await first.callTool("probe", {}, new AbortController().signal);
    expect(result.content).toEqual([{ type: "text", text: "probe ccr_" }]);
    const call = sent.at(-1)?.call as IsolatedConnectorCallScope;
    const signal = new AbortController().signal;
    // the call has ended: its scope refuses even its own session's IDs
    await expect(call.callback(idsA.auth, undefined, signal)).rejects.toMatchObject({
      code: "refused",
    });
    // a live call of session A refuses session B's IDs and forged ones
    let live: IsolatedConnectorCallScope | undefined;
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      script.tools = () => {
        live = sent.at(-1)?.call as IsolatedConnectorCallScope;
        resolve();
        // the listing stays in flight until the checks below are done
        return new Promise((done) => {
          finish = () => done([]);
        });
      };
    });
    const listing = first.listTools();
    await held;
    const scope = live as IsolatedConnectorCallScope;
    await expect(scope.callback(idsB.auth, undefined, signal)).rejects.toMatchObject({
      code: "refused",
    });
    await expect(
      scope.callback(randomBytes(32).toString("base64url"), undefined, signal),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(scope.callback(idsA.auth, undefined, signal)).resolves.toMatchObject({
      secretRef: expect.stringMatching(/^ccr_/),
    });
    finish();
    await listing;
    // the session's optional callbacks were never offered: none was provided
    expect(Object.keys(idsA).sort()).toEqual(["auth", "unauthorized"]);
  });

  it("cannot make the kernel refresh at will: one refresh, only after a 401 for its reference", async () => {
    const oauth = await startFakeOAuthServer({
      clients: [{ clientId: "client", clientSecret: "s3cret" }],
    });
    try {
      // the kernel's refresh: a real token request to the authorization server
      const refresh = async () => {
        await fetch(`${oauth.issuer}/token`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: `Basic ${Buffer.from("client:s3cret").toString("base64")}`,
          },
          body: "grant_type=client_credentials",
        });
      };
      const references = new ConnectorReferences();
      const connector = scripted({ tools: () => [], opened: [], closed: 0 });
      const endpoint = { url: "https://api.example.com/mcp" };
      const auth = connectorAuth({
        references,
        plugin: "scripted",
        orgId: ORG,
        connector,
        endpoint,
        injection: async () => ({ headers: { Authorization: "Bearer stored-token" } }),
        refresh,
        signal: new AbortController().signal,
        ttlMs: 30_000,
      });
      const script: Script = { tools: () => [], opened: [], closed: 0 };
      const child = lane("lane-a", ORG);
      const { kernel, sent } = facade(child, scripted(script));
      const session = await kernel.open({ ...openArgs(auth), onUnauthorized: auth.onUnauthorized });
      const ids = sent.find((entry) => entry.method === "open")?.request.callbacks as Record<
        string,
        string
      >;
      let live: IsolatedConnectorCallScope | undefined;
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        script.tools = () => {
          live = sent.at(-1)?.call as IsolatedConnectorCallScope;
          resolve();
          return new Promise((done) => {
            finish = () => done([]);
          });
        };
      });
      const listing = session.listTools();
      await held;
      const scope = live as IsolatedConnectorCallScope;
      const signal = new AbortController().signal;
      const tokenRequests = () => oauth.tokenRequests.length;
      // a child alternating auth and unauthorized 50 times, never sending a request: no refresh
      for (let i = 0; i < 50; i++) {
        await scope.callback(ids.auth, undefined, signal);
        await scope.callback(ids.unauthorized, undefined, signal);
      }
      expect(tokenRequests()).toBe(0);
      // a request with its reference got a 401 (the kernel's request path reports it): one refresh
      const { secretRef } = (await scope.callback(ids.auth, undefined, signal)) as {
        secretRef: string;
      };
      const claimed = references.claim({
        plugin: "scripted",
        orgId: ORG,
        ref: secretRef,
        url: `${endpoint.url}`,
      });
      claimed.observe?.(401);
      await scope.callback(ids.unauthorized, undefined, signal);
      expect(tokenRequests()).toBe(1);
      // and never again in this operation, whatever the child does
      for (let i = 0; i < 50; i++) {
        const next = (await scope.callback(ids.auth, undefined, signal)) as { secretRef: string };
        references
          .claim({ plugin: "scripted", orgId: ORG, ref: next.secretRef, url: endpoint.url })
          .observe?.(401);
        await scope.callback(ids.unauthorized, undefined, signal);
      }
      expect(tokenRequests()).toBe(1);
      finish();
      await listing;
      await session.close();
      auth.end();
    } finally {
      await oauth.stop();
    }
  });

  it("never lets anything but a connector reference cross as auth()", async () => {
    const script: Script = { tools: () => [], opened: [], closed: 0 };
    const child = lane("lane-a", ORG);
    const { kernel, leases } = facade(child, scripted(script));
    // a kernel auth that answers a raw value is refused at the boundary
    await expect(
      kernel.open(openArgs(async () => ({ secretRef: "Bearer raw-token" as never }))),
    ).rejects.toBeDefined();
    expect(child.sessions.size).toBe(0);
    // the lease of a failed open is given back
    expect(leases.map((entry) => entry.released)).toEqual([1]);
  });

  it("serves the pages of one listing from its cache, stable across calls", async () => {
    let version = 0;
    const description = "x".repeat(5_000);
    const script: Script = {
      tools: () => {
        version++;
        return Array.from({ length: 100 }, (_, i) => ({
          name: `v${version}_${i}`,
          description,
          inputSchema: {},
        }));
      },
      opened: [],
      closed: 0,
    };
    const child = lane("lane-a", ORG);
    const { kernel, sent } = facade(child, scripted(script));
    const session = await kernel.open(openArgs());
    const first = await session.listTools();
    expect(first.map((tool) => tool.name)).toEqual(
      Array.from({ length: 100 }, (_, i) => `v1_${i}`),
    );
    const pages = sent.filter((entry) => entry.method === "list");
    expect(pages.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(first).length).toBeGreaterThan(2 * CONNECTOR_PAGE_BYTES);
    // the plugin's list was read once per listing, however many pages it took
    expect(version).toBe(1);
    const handle = pages[0]?.request.handle as string;
    const stale = (await child.invoke(CONNECTOR_CALLBACKS.list, {
      orgId: ORG,
      handle,
      list: "tools",
    })) as { next: string };
    // a new listing (version 2) makes the cursors of the older one stale
    await child.invoke(CONNECTOR_CALLBACKS.list, { orgId: ORG, handle, list: "tools" });
    await expect(
      child.invoke(CONNECTOR_CALLBACKS.list, {
        orgId: ORG,
        handle,
        list: "tools",
        cursor: stale.next,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    const second = await session.listTools();
    expect(second.every((tool) => tool.name.startsWith("v4_"))).toBe(true);
  });

  it("expires a session after the largest operation deadline and closes all with the lane", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const script: Script = { tools: () => [], opened: [], closed: 0 };
    const child = lane("lane-a", ORG);
    const { kernel, sent } = facade(child, scripted(script));
    await kernel.open(openArgs());
    const handle = () => sent.at(-1)?.request.handle as string;
    const session = await kernel.open(openArgs());
    await session.listTools();
    const kept = handle();
    expect(child.sessions.size).toBe(2);
    await vi.advanceTimersByTimeAsync(CONNECTOR_SESSION_MAX_MS);
    expect(child.sessions.size).toBe(0);
    expect(script.closed).toBe(2);
    await expect(
      child.invoke(CONNECTOR_CALLBACKS.list, { orgId: ORG, handle: kept, list: "tools" }),
    ).rejects.toMatchObject({ code: "refused" });
    await kernel.open(openArgs());
    await child.sessions.closeAll();
    expect(child.sessions.size).toBe(0);
    expect(script.closed).toBe(3);
  });
});
