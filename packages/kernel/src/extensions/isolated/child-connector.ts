import { randomBytes } from "node:crypto";
import {
  type Connector,
  type ConnectorOpenArgs,
  type ConnectorSession,
  connectorEndpointJsonSchema,
  type SecretReference,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import {
  CONNECTOR_CALLBACKS,
  CONNECTOR_ENDPOINT_BYTES,
  CONNECTOR_SESSION_MAX_MS,
  CONNECTOR_SESSIONS_PER_LANE,
  type ConnectorList,
  connectorChunk,
  connectorCredential,
  connectorElicitationResponse,
  connectorErrorReply,
  connectorPage,
  connectorRequest,
  connectorResultOrStream,
  jsonBytes,
} from "./codecs/connector.js";
import { checkControlReply } from "./codecs/framing.js";
import { IsolatedRpcError } from "./rpc-frame.js";

type Handler = (args: unknown[], signal: AbortSignal) => unknown | Promise<unknown>;

/**
 * A ToolError of the plugin, also one from a copy of the SDK the package bundled: its message is
 * the plugin's model-facing English text, which crosses (bounded) as in process.
 */
function isToolError(error: unknown): error is ToolError {
  return error instanceof ToolError || (error instanceof Error && error.name === "ToolError");
}

/** What the child knows of its own lane: the kernel's lane nonce, its org and its mode. */
export interface ChildLaneIdentity {
  lane: string | undefined;
  orgId: string | undefined;
  mode: string | undefined;
}

/** A broker call `connector.callback` of the current invocation. */
export type ConnectorCallback = (id: string, payload?: unknown) => Promise<unknown>;

/** Results kept for the kernel to read per session (a result too large for one reply). */
const STREAMS_PER_SESSION = 4;

interface Entry {
  lane: string;
  orgId: string;
  session?: ConnectorSession;
  /** An inspection's operations (an `inspect` entry has no session). */
  operations?: readonly unknown[];
  stop: AbortController;
  lists: Map<ConnectorList, { generation: number; items: readonly unknown[] }>;
  generation: number;
  streams: Map<string, Uint8Array>;
  nextStream: number;
  timer: ReturnType<typeof setTimeout>;
}

/** The `connector@1` descriptor the child registers: static shape only, no function. */
export interface ConnectorDescriptor {
  kind: "connector";
  id: "connector.open";
  connectorKind: string;
  endpointSchema: Record<string, unknown>;
  inspect: boolean;
}

/**
 * The child's connector sessions of its one lane (plan task 3.2d). A session lives here between the
 * kernel's calls, keyed by a 32-byte random handle bound to this lane and its org: a handle from
 * another lane is unknown here, one presented for another org is refused, and one older than the
 * largest operation deadline ({@link CONNECTOR_SESSION_MAX_MS}) is gone. Lists are cached per handle
 * and served in pages; the cache keeps the pages of one listing stable across calls. Every session
 * closes when the lane closes ({@link closeAll}).
 */
export class ChildConnectorSessions {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly identity: () => ChildLaneIdentity,
    private readonly callback: ConnectorCallback,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** The descriptor and handlers of a provided `connector@1` implementation. */
  register(connector: Connector): {
    descriptor: ConnectorDescriptor;
    handlers: [string, Handler][];
  } {
    if (
      typeof connector?.kind !== "string" ||
      connector.kind.length === 0 ||
      connector.kind.length > 64 ||
      typeof connector.open !== "function" ||
      typeof connector.endpointSchema?.safeParse !== "function" ||
      (connector.inspect !== undefined && typeof connector.inspect !== "function")
    ) {
      throw new Error("Invalid connector");
    }
    let endpointSchema: Record<string, unknown>;
    try {
      endpointSchema = connectorEndpointJsonSchema(connector.endpointSchema);
    } catch {
      throw new Error("Invalid connector endpoint schema");
    }
    if ((jsonBytes(endpointSchema) ?? Infinity) > CONNECTOR_ENDPOINT_BYTES)
      throw new Error("Invalid connector endpoint schema");
    const inspect = connector.inspect?.bind(connector);
    const handlers: [string, Handler][] = [
      [CONNECTOR_CALLBACKS.open, ([value], signal) => this.open(connector, value, signal)],
      [CONNECTOR_CALLBACKS.list, ([value]) => this.list(value)],
      [CONNECTOR_CALLBACKS.callTool, ([value], signal) => this.callTool(value, signal)],
      [CONNECTOR_CALLBACKS.readResource, ([value]) => this.readResource(value)],
      [CONNECTOR_CALLBACKS.getPrompt, ([value]) => this.getPrompt(value)],
      [CONNECTOR_CALLBACKS.read, ([value]) => this.read(value)],
      [CONNECTOR_CALLBACKS.close, ([value]) => this.close(value)],
    ];
    if (inspect) {
      handlers.push([
        CONNECTOR_CALLBACKS.inspect,
        ([value], signal) => this.inspect(inspect, value, signal),
      ]);
    }
    return {
      descriptor: {
        kind: "connector",
        id: CONNECTOR_CALLBACKS.open,
        connectorKind: connector.kind,
        endpointSchema,
        inspect: inspect !== undefined,
      },
      handlers,
    };
  }

  /** The lane is closing: every session closes (best effort; their calls are over). */
  async closeAll(): Promise<void> {
    const handles = [...this.entries.keys()];
    await Promise.allSettled(handles.map((handle) => this.drop(handle)));
  }

  /** This lane's identity, for a call made for `orgId`: refused anywhere but its own org lane. */
  private lane(orgId: string): string {
    const { lane, orgId: own, mode } = this.identity();
    if (mode !== "org" || lane === undefined || own === undefined || own !== orgId)
      throw new IsolatedRpcError("refused");
    return lane;
  }

  private entry(orgId: string, handle: string): Entry {
    const lane = this.lane(orgId);
    const entry = this.entries.get(handle);
    if (!entry || entry.lane !== lane || entry.orgId !== orgId)
      throw new IsolatedRpcError("refused");
    return entry;
  }

  private keep(entry: Omit<Entry, "timer">): string {
    if (this.entries.size >= CONNECTOR_SESSIONS_PER_LANE) throw new IsolatedRpcError("overloaded");
    const handle = randomBytes(32).toString("base64url");
    const timer = setTimeout(() => void this.drop(handle), CONNECTOR_SESSION_MAX_MS);
    timer.unref();
    this.entries.set(handle, { ...entry, timer });
    return handle;
  }

  private async drop(handle: string): Promise<void> {
    const entry = this.entries.get(handle);
    if (!entry) return;
    this.entries.delete(handle);
    clearTimeout(entry.timer);
    entry.lists.clear();
    entry.streams.clear();
    try {
      // the session's signal is still live while it closes (it may end its remote session)
      await entry.session?.close().catch(() => {});
    } finally {
      entry.stop.abort();
    }
  }

  private async open(connector: Connector, value: unknown, signal: AbortSignal) {
    const request = connectorRequest("open", value);
    const lane = this.lane(request.orgId);
    if (this.entries.size >= CONNECTOR_SESSIONS_PER_LANE) throw new IsolatedRpcError("overloaded");
    const ids = request.callbacks;
    const call = this.callback;
    const stop = new AbortController();
    const args: ConnectorOpenArgs = {
      endpoint: request.endpoint,
      orgId: request.orgId,
      // the session's own signal: it outlives this call and ends with the session
      signal: stop.signal,
      // the kernel answers with a one-use reference (`ccr_…`), never a credential
      auth: async () => {
        const { secretRef } = connectorCredential(await call(ids.auth));
        return secretRef === undefined ? {} : { secretRef: secretRef as SecretReference };
      },
      onUnauthorized: async () => {
        await call(ids.unauthorized);
      },
      ...(ids.elicit !== undefined && {
        onElicit: async (elicitation) =>
          connectorElicitationResponse(await call(ids.elicit as string, elicitation)),
      }),
      ...(ids.toolsChanged !== undefined && {
        onToolsChanged: async () => {
          await call(ids.toolsChanged as string);
        },
      }),
    };
    let session: ConnectorSession;
    try {
      session = await connector.open(args);
    } catch (error) {
      stop.abort();
      if (isToolError(error)) return checkControlReply(connectorErrorReply(error));
      throw error;
    }
    if (signal.aborted || typeof session?.callTool !== "function") {
      // the kernel stopped waiting (or the plugin returned no session): nothing may linger
      stop.abort();
      await session?.close?.().catch(() => {});
      throw signal.aborted ? new IsolatedRpcError("cancelled") : new IsolatedRpcError("invalid");
    }
    let handle: string;
    try {
      handle = this.keep({
        lane,
        orgId: request.orgId,
        session,
        stop,
        lists: new Map(),
        generation: 0,
        streams: new Map(),
        nextStream: 0,
      });
    } catch (error) {
      stop.abort();
      await session.close().catch(() => {});
      throw error;
    }
    return {
      handle,
      has: {
        listResources: typeof session.listResources === "function",
        readResource: typeof session.readResource === "function",
        listPrompts: typeof session.listPrompts === "function",
        getPrompt: typeof session.getPrompt === "function",
      },
    };
  }

  private async inspect(
    inspect: NonNullable<Connector["inspect"]>,
    value: unknown,
    signal: AbortSignal,
  ) {
    const request = connectorRequest("inspect", value);
    const lane = this.lane(request.orgId);
    let inspection: Awaited<ReturnType<typeof inspect>>;
    try {
      inspection = await inspect({ endpoint: request.endpoint, orgId: request.orgId, signal });
    } catch (error) {
      if (isToolError(error)) return checkControlReply(connectorErrorReply(error));
      throw error;
    }
    signal.throwIfAborted();
    const operations = inspection?.operations;
    if (operations !== undefined && !Array.isArray(operations))
      throw new IsolatedRpcError("invalid");
    const handle = this.keep({
      lane,
      orgId: request.orgId,
      ...(operations !== undefined && { operations }),
      stop: new AbortController(),
      lists: new Map(),
      generation: 0,
      streams: new Map(),
      nextStream: 0,
    });
    return checkControlReply({
      handle,
      authHints: inspection?.authHints ?? [],
      operations: operations !== undefined,
    });
  }

  private async list(value: unknown) {
    const request = connectorRequest("list", value);
    const entry = this.entry(request.orgId, request.handle);
    let cached = entry.lists.get(request.list);
    let offset = 0;
    if (request.cursor === undefined) {
      // a new listing: read the plugin's whole array once, then serve it page by page
      let items: unknown;
      try {
        items = await this.source(entry, request.list);
      } catch (error) {
        if (isToolError(error)) return checkControlReply(connectorErrorReply(error));
        throw error;
      }
      if (!Array.isArray(items)) throw new IsolatedRpcError("invalid");
      cached = { generation: ++entry.generation, items };
      entry.lists.set(request.list, cached);
    } else {
      const match = /^([0-9]{1,9})\.([0-9]{1,9})$/.exec(request.cursor);
      // a cursor of an older listing (or another list) is stale: the pages would not fit
      if (!match || !cached || Number(match[1]) !== cached.generation)
        throw new IsolatedRpcError("invalid");
      offset = Number(match[2]);
      if (offset <= 0 || offset >= cached.items.length) throw new IsolatedRpcError("invalid");
    }
    const page = connectorPage(cached.items, offset);
    if ("tooLarge" in page) return { tooLarge: true };
    return checkControlReply({
      items: page.items,
      ...(page.end < cached.items.length && { next: `${cached.generation}.${page.end}` }),
    });
  }

  private source(entry: Entry, list: ConnectorList): Promise<unknown> | unknown {
    if (list === "operations") {
      if (entry.operations === undefined) throw new IsolatedRpcError("refused");
      return entry.operations;
    }
    const session = entry.session;
    if (!session) throw new IsolatedRpcError("refused");
    if (list === "tools") return session.listTools();
    if (list === "resources") {
      if (typeof session.listResources !== "function") throw new IsolatedRpcError("refused");
      return session.listResources();
    }
    if (typeof session.listPrompts !== "function") throw new IsolatedRpcError("refused");
    return session.listPrompts();
  }

  private result(entry: Entry, value: unknown) {
    return checkControlReply(
      connectorResultOrStream(value, (bytes) => {
        if (entry.streams.size >= STREAMS_PER_SESSION) {
          const oldest = entry.streams.keys().next().value;
          if (oldest !== undefined) entry.streams.delete(oldest);
        }
        const id = `r${++entry.nextStream}`;
        entry.streams.set(id, bytes);
        return id;
      }),
    );
  }

  private async run(entry: Entry, work: (session: ConnectorSession) => Promise<unknown>) {
    const session = entry.session;
    if (!session) throw new IsolatedRpcError("refused");
    let value: unknown;
    try {
      value = await work(session);
    } catch (error) {
      if (isToolError(error)) return checkControlReply(connectorErrorReply(error));
      throw error;
    }
    return this.result(entry, value);
  }

  private callTool(value: unknown, signal: AbortSignal) {
    const request = connectorRequest("callTool", value);
    const entry = this.entry(request.orgId, request.handle);
    return this.run(entry, (session) =>
      session.callTool(
        request.name,
        request.input,
        signal,
        request.spec === undefined ? undefined : { spec: request.spec as never },
      ),
    );
  }

  private readResource(value: unknown) {
    const request = connectorRequest("readResource", value);
    const entry = this.entry(request.orgId, request.handle);
    return this.run(entry, (session) => {
      if (typeof session.readResource !== "function") throw new IsolatedRpcError("refused");
      return session.readResource(request.uri);
    });
  }

  private getPrompt(value: unknown) {
    const request = connectorRequest("getPrompt", value);
    const entry = this.entry(request.orgId, request.handle);
    return this.run(entry, (session) => {
      if (typeof session.getPrompt !== "function") throw new IsolatedRpcError("refused");
      return session.getPrompt(request.name, request.args);
    });
  }

  private read(value: unknown) {
    const request = connectorRequest("read", value);
    const entry = this.entry(request.orgId, request.handle);
    const bytes = entry.streams.get(request.stream);
    if (!bytes) throw new IsolatedRpcError("refused");
    const chunk = connectorChunk(bytes, request.offset);
    // the last chunk read: the kernel has the whole result
    if (request.offset + Buffer.from(chunk.chunk, "base64").byteLength >= bytes.byteLength)
      entry.streams.delete(request.stream);
    return chunk;
  }

  private async close(value: unknown) {
    const request = connectorRequest("close", value);
    // a handle of another org or lane is refused like any other call
    this.entry(request.orgId, request.handle);
    await this.drop(request.handle);
    return null;
  }
}
