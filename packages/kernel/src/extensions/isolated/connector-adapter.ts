import { randomBytes } from "node:crypto";
import type {
  Connector,
  ConnectorInspection,
  ConnectorOpenArgs,
  ConnectorSession,
  PromptInfo,
  RenderedPrompt,
  ToolResult,
  ToolSpec,
} from "@capybara-hq/plugin-sdk";
import {
  connectorEndpointOrigins,
  credentialOriginFields,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import type { ZodTypeAny } from "zod";
import { toolCallDeadlines } from "../../tools/call-deadline.js";
import {
  isConnectorReference,
  registerConnectorEndpointJsonSchema,
} from "../../tools/connector-references.js";
import { untilAborted } from "../../until-aborted.js";
import {
  type ConnectorList,
  ConnectorListAssembly,
  type ConnectorListItem,
  type ConnectorMethod,
  connectorElicitation,
  connectorInspectReply,
  connectorOpenReply,
  connectorRenderedPrompt,
  connectorResultReply,
  connectorToolResult,
  readConnectorStream,
} from "./codecs/connector.js";
import { ISOLATED_CALL_TIMEOUT_MS } from "./lane-limits.js";
import type { IsolatedConnectorCallScope, IsolatedSessionLease } from "./lanes.js";
import { IsolatedRpcError } from "./rpc-frame.js";

/**
 * Where a connector call runs: on a session's lease, or (`open`, `inspect`) on a new lease the
 * dispatcher admits after the grant check and hands back through `open`.
 */
export type ConnectorPin =
  | { lease: IsolatedSessionLease }
  | { open: (lease: IsolatedSessionLease) => void };

/** One connector invocation through the revision's dispatcher (revision.ts `send`). */
export type ConnectorSend = (
  method: ConnectorMethod,
  request: Record<string, unknown>,
  options: {
    orgId: string;
    signal: AbortSignal | undefined;
    /** Absolute, on the `performance.now()` clock. */
    deadline: number;
    pin: ConnectorPin;
    call?: IsolatedConnectorCallScope | undefined;
  },
) => Promise<unknown>;

/** How long `close()` waits for the child (the in-process close wait). */
const CLOSE_WAIT_MS = 1_000;

type CallbackKind = "auth" | "unauthorized" | "elicit" | "toolsChanged";

/** The deadline of the operation `signal` belongs to, never more than one call cap from now. */
function operationDeadline(signal: AbortSignal): number {
  return Math.min(
    toolCallDeadlines.get(signal) ?? Infinity,
    performance.now() + ISOLATED_CALL_TIMEOUT_MS,
  );
}

const refused = () => new IsolatedRpcError("refused");

/**
 * Where the calls of one session (or one `inspect`) may send requests: the origins of the URL
 * fields of the endpoint the kernel passed (`connectorEndpointOrigins` over the registered endpoint
 * JSON Schema), never what the child reports. Exact origins: no suffix or subdomain matching.
 */
export class EndpointDestinations {
  private readonly origins: ReadonlySet<string>;

  constructor(
    schema: Record<string, unknown>,
    endpoint: unknown,
    /** The credential-origin fields, named in the error of a refused destination. */
    private readonly fields: readonly string[],
  ) {
    this.origins = new Set(connectorEndpointOrigins(schema, endpoint));
  }

  has(url: URL): boolean {
    return this.origins.has(url.origin);
  }

  /** What a call fails with after the broker refused one of its requests (model-visible). */
  refusal(host: string, reason: string | undefined): ToolError {
    const target = host || "the connector's server";
    if (reason !== undefined) {
      return new ToolError(
        `The request to ${target} was refused by the platform's network rules: ${reason} Ask an administrator to check the connector's endpoint.`,
      );
    }
    const fix =
      this.fields.length > 0
        ? `Ask an administrator to set ${this.fields.join(" or ")} in the connector's endpoint to the address of the service it calls.`
        : "Ask an administrator to check the connector's endpoint URLs.";
    return new ToolError(
      `The request to ${target} was refused: an isolated connector may reach only the origins of its endpoint's URLs. ${fix}`,
    );
  }
}

/**
 * The kernel callbacks of one session, behind random session-bound IDs (32 bytes each). The
 * kernel's own functions (`auth`, `onUnauthorized`, …) never leave this object; the child holds
 * only the IDs and reaches a function through a broker call of a live call of this session.
 */
class SessionCallbacks {
  private readonly kinds = new Map<string, CallbackKind>();
  /** The references this session's `auth` handed out (bounded by the registry's per-operation cap). */
  private readonly refs = new Set<string>();
  readonly ids: { auth: string; unauthorized: string; elicit?: string; toolsChanged?: string };

  constructor(private readonly args: ConnectorOpenArgs) {
    const issue = (kind: CallbackKind) => {
      const id = randomBytes(32).toString("base64url");
      this.kinds.set(id, kind);
      return id;
    };
    this.ids = {
      auth: issue("auth"),
      unauthorized: issue("unauthorized"),
      // optional callbacks cross only when the kernel provides them, as in process
      ...(args.onElicit && { elicit: issue("elicit") }),
      ...(args.onToolsChanged && { toolsChanged: issue("toolsChanged") }),
    };
  }

  /** A call of the session: callbacks are accepted while it is live, then refused. */
  begin(destinations: EndpointDestinations): SessionCall {
    return new SessionCall(destinations, this);
  }

  owns(ref: string): boolean {
    return this.refs.has(ref);
  }

  kind(id: unknown): CallbackKind | undefined {
    return typeof id === "string" ? this.kinds.get(id) : undefined;
  }

  async run(kind: CallbackKind, payload: unknown): Promise<unknown> {
    const { args } = this;
    switch (kind) {
      case "auth": {
        if (payload !== undefined) throw new IsolatedRpcError("invalid");
        // the kernel keeps the credential: only a one-use connector reference crosses
        const { secretRef } = await args.auth();
        if (secretRef === undefined) return {};
        if (!isConnectorReference(secretRef)) throw refused();
        this.refs.add(secretRef);
        return { secretRef };
      }
      case "unauthorized":
        if (payload !== undefined) throw new IsolatedRpcError("invalid");
        await args.onUnauthorized();
        return null;
      case "elicit": {
        if (!args.onElicit) throw refused();
        return await args.onElicit(connectorElicitation(payload));
      }
      case "toolsChanged":
        if (payload !== undefined) throw new IsolatedRpcError("invalid");
        if (!args.onToolsChanged) throw refused();
        await args.onToolsChanged();
        return null;
    }
  }
}

/**
 * One call of a session (one invocation), or of an `inspect`: the scope the broker hands the
 * broker calls of that invocation. A callback is refused once the call has ended, and an ID of
 * another session is unknown here (an `inspect` call has none). Its requests may reach the
 * endpoint's origins while it is live. A kernel callback that failed is remembered, so the call
 * fails with the kernel's own error (a missing credential, a disabled connector, an elicitation to
 * ask) rather than the child's code, as it would in process; so is a request the broker refused,
 * which becomes an actionable ToolError naming the host.
 */
class SessionCall implements IsolatedConnectorCallScope {
  private active = true;
  private kernelError: { error: unknown } | undefined;
  private refusal: ToolError | undefined;

  constructor(
    private readonly destinations: EndpointDestinations,
    private readonly callbacks?: SessionCallbacks,
  ) {}

  async callback(id: unknown, payload: unknown, signal: AbortSignal): Promise<unknown> {
    const kind = this.callbacks?.kind(id);
    if (!this.active || !this.callbacks || kind === undefined) throw refused();
    try {
      return await untilAborted(this.callbacks.run(kind, payload), signal);
    } catch (error) {
      if (this.active && !(error instanceof IsolatedRpcError)) this.kernelError ??= { error };
      throw error;
    }
  }

  owns(ref: string): boolean {
    return this.active && this.callbacks?.owns(ref) === true;
  }

  reaches(url: URL): boolean {
    return this.active && this.destinations.has(url);
  }

  refused(host: string, reason?: string): void {
    if (this.active) this.refusal ??= this.destinations.refusal(host, reason);
  }

  end(): void {
    this.active = false;
  }

  /**
   * What the call fails with: a ToolError of the plugin, else a kernel callback's own error, else
   * the refusal of one of its requests, else the error as it came.
   */
  failure(error: unknown): unknown {
    if (error instanceof ToolError) return error;
    if (this.kernelError !== undefined) return this.kernelError.error;
    return this.refusal ?? error;
  }
}

/** The session facade of the kernel: each method is one invocation on the pinned lane. */
class IsolatedConnectorSession {
  private closing: Promise<void> | undefined;
  private readonly onOperationEnd = () => void this.close();

  constructor(
    private readonly send: ConnectorSend,
    private readonly args: ConnectorOpenArgs,
    private readonly callbacks: SessionCallbacks,
    private readonly destinations: EndpointDestinations,
    private readonly lease: IsolatedSessionLease,
    private readonly handle: string,
  ) {
    // the operation is over (cancelled, timed out): close the session and give the lane back
    args.signal.addEventListener("abort", this.onOperationEnd, { once: true });
    if (args.signal.aborted) this.onOperationEnd();
  }

  private async call(
    method: Exclude<ConnectorMethod, "open" | "inspect" | "close">,
    request: Record<string, unknown>,
    signal: AbortSignal = this.args.signal,
  ): Promise<unknown> {
    if (this.lease.signal.reason instanceof IsolatedRpcError) throw this.lease.signal.reason;
    if (
      this.lease.signal.reason instanceof DOMException &&
      this.lease.signal.reason.name === "TimeoutError"
    )
      throw new IsolatedRpcError("deadline");
    if (this.closing || this.lease.signal.aborted) throw new IsolatedRpcError("closed");
    const call = this.callbacks.begin(this.destinations);
    try {
      return await this.send(
        method,
        { orgId: this.args.orgId, handle: this.handle, ...request },
        {
          orgId: this.args.orgId,
          signal,
          deadline: this.lease.deadline,
          pin: { lease: this.lease },
          call,
        },
      );
    } catch (error) {
      throw call.failure(error);
    } finally {
      call.end();
    }
  }

  async list<L extends ConnectorList>(list: L): Promise<ConnectorListItem<L>[]> {
    const assembly = new ConnectorListAssembly(list);
    let cursor: string | undefined;
    do {
      cursor = assembly.add(await this.call("list", { list, ...(cursor && { cursor }) }));
    } while (cursor !== undefined);
    return assembly.items;
  }

  async result(
    method: "callTool" | "readResource" | "getPrompt",
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const reply = connectorResultReply(await this.call(method, request, signal));
    if ("result" in reply) return reply.result;
    const { id, bytes } = reply.stream;
    return readConnectorStream(bytes, (offset) =>
      this.call("read", { stream: id, offset }, signal),
    );
  }

  close(): Promise<void> {
    this.closing ??= this.shut();
    return this.closing;
  }

  private async shut(): Promise<void> {
    this.args.signal.removeEventListener("abort", this.onOperationEnd);
    // closing is a call of the session too: the plugin may end its remote session with a request
    // (its `auth()` still answers while the operation's references live, as in process)
    const call = this.callbacks.begin(this.destinations);
    try {
      if (!this.lease.signal.aborted) {
        await this.send(
          "close",
          { orgId: this.args.orgId, handle: this.handle },
          {
            orgId: this.args.orgId,
            signal: undefined,
            deadline: Math.min(this.lease.deadline, performance.now() + CLOSE_WAIT_MS),
            pin: { lease: this.lease },
            call,
          },
        );
      }
    } catch {
      // the child also closes the session when its lane closes, and expires it
    } finally {
      call.end();
      this.lease.release();
    }
  }

  facade(has: {
    listResources: boolean;
    readResource: boolean;
    listPrompts: boolean;
    getPrompt: boolean;
  }): ConnectorSession {
    const session: ConnectorSession = {
      listTools: () => this.list("tools") as Promise<ToolSpec[]>,
      callTool: async (name, input, signal, ctx) =>
        connectorToolResult(
          await this.result(
            "callTool",
            { name, input: input ?? null, ...(ctx?.spec && { spec: ctx.spec }) },
            signal,
          ),
        ),
      close: () => this.close(),
    };
    if (has.listResources) session.listResources = () => this.list("resources");
    if (has.readResource)
      session.readResource = async (uri): Promise<ToolResult> =>
        connectorToolResult(await this.result("readResource", { uri }));
    if (has.listPrompts) session.listPrompts = () => this.list("prompts") as Promise<PromptInfo[]>;
    if (has.getPrompt)
      session.getPrompt = async (name, args): Promise<RenderedPrompt> =>
        connectorRenderedPrompt(await this.result("getPrompt", { name, args }));
    return session;
  }
}

async function openSession(
  send: ConnectorSend,
  args: ConnectorOpenArgs,
  destinationsOf: (endpoint: unknown) => EndpointDestinations,
): Promise<ConnectorSession> {
  if (args.signal.aborted) throw new IsolatedRpcError("cancelled");
  const callbacks = new SessionCallbacks(args);
  // the endpoint the kernel opens the session with: its calls reach these origins only
  const destinations = destinationsOf(args.endpoint);
  let lease: IsolatedSessionLease | undefined;
  let abandoned = false;
  const call = callbacks.begin(destinations);
  try {
    const reply = await send(
      "open",
      { orgId: args.orgId, endpoint: args.endpoint, callbacks: callbacks.ids },
      {
        orgId: args.orgId,
        signal: args.signal,
        deadline: operationDeadline(args.signal),
        pin: {
          open: (admitted) => {
            // admitted after this open was abandoned (its codec ran out): give it back at once
            if (abandoned) admitted.release();
            else lease = admitted;
          },
        },
        call,
      },
    );
    const { handle, has } = connectorOpenReply(reply);
    if (!lease) throw new IsolatedRpcError("closed");
    return new IsolatedConnectorSession(send, args, callbacks, destinations, lease, handle).facade(
      has,
    );
  } catch (error) {
    // nothing was opened in the child (an error reply keeps no session): give the lane back
    abandoned = true;
    lease?.release();
    throw call.failure(error);
  } finally {
    call.end();
  }
}

async function inspectEndpoint(
  send: ConnectorSend,
  args: Parameters<NonNullable<Connector["inspect"]>>[0],
  destinationsOf: (endpoint: unknown) => EndpointDestinations,
): Promise<ConnectorInspection> {
  if (args.signal.aborted) throw new IsolatedRpcError("cancelled");
  // an inspection reads the endpoint the kernel passed: its requests reach these origins only
  const destinations = destinationsOf(args.endpoint);
  /** One inspection invocation, its requests bound to the endpoint's origins while it runs. */
  const run = async (
    method: ConnectorMethod,
    request: Record<string, unknown>,
    options: Omit<Parameters<ConnectorSend>[2], "call">,
  ): Promise<unknown> => {
    const call = new SessionCall(destinations);
    try {
      return await send(method, request, { ...options, call });
    } catch (error) {
      throw call.failure(error);
    } finally {
      call.end();
    }
  };
  let lease: IsolatedSessionLease | undefined;
  const pinned = () => {
    if (!lease || lease.signal.aborted) throw new IsolatedRpcError("closed");
    return lease;
  };
  let handle: string | undefined;
  let abandoned = false;
  try {
    const reply = connectorInspectReply(
      await run(
        "inspect",
        { orgId: args.orgId, endpoint: args.endpoint },
        {
          orgId: args.orgId,
          signal: args.signal,
          deadline: operationDeadline(args.signal),
          pin: {
            open: (admitted) => {
              if (abandoned) admitted.release();
              else lease = admitted;
            },
          },
        },
      ),
    );
    handle = reply.handle;
    if (!reply.operations) return { authHints: reply.authHints };
    const operations = new ConnectorListAssembly("operations");
    let cursor: string | undefined;
    do {
      const current = pinned();
      cursor = operations.add(
        await run(
          "list",
          { orgId: args.orgId, handle, list: "operations", ...(cursor && { cursor }) },
          {
            orgId: args.orgId,
            signal: args.signal,
            deadline: current.deadline,
            pin: { lease: current },
          },
        ),
      );
    } while (cursor !== undefined);
    return { authHints: reply.authHints, operations: operations.items };
  } finally {
    const current = lease;
    if (current && handle !== undefined && !current.signal.aborted) {
      await run(
        "close",
        { orgId: args.orgId, handle },
        {
          orgId: args.orgId,
          signal: undefined,
          deadline: Math.min(current.deadline, performance.now() + CLOSE_WAIT_MS),
          pin: { lease: current },
        },
      ).catch(() => {});
    }
    abandoned = true;
    current?.release();
  }
}

/**
 * The kernel's `connector@1` implementation of an isolated connector extension (plan task 3.2d).
 * `kind` and the endpoint schema come from registration (static JSON Schema, compiled to the
 * bounded subset for validation); the credential origins are read from the registered JSON Schema,
 * and so are the destination origins each session's (and each inspection's) requests may reach.
 * `open` returns a session facade pinned to the lane that opened the session.
 */
export function isolatedConnector(options: {
  kind: string;
  endpointSchema: ZodTypeAny;
  endpointJsonSchema: Record<string, unknown>;
  inspect: boolean;
  send: ConnectorSend;
}): Connector {
  const { send, endpointJsonSchema } = options;
  const fields = credentialOriginFields(endpointJsonSchema);
  const destinationsOf = (endpoint: unknown) =>
    new EndpointDestinations(endpointJsonSchema, endpoint, fields);
  const connector: Connector = {
    kind: options.kind,
    endpointSchema: options.endpointSchema,
    open: (args) => openSession(send, args, destinationsOf),
    ...(options.inspect && { inspect: (args) => inspectEndpoint(send, args, destinationsOf) }),
  };
  registerConnectorEndpointJsonSchema(connector, options.endpointJsonSchema);
  return connector;
}
