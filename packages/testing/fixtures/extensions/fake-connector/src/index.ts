import {
  type AuthHint,
  CONNECTOR_EXTENSION_POINT,
  type Connector,
  type ConnectorInspection,
  type ConnectorOpenArgs,
  type ConnectorSession,
  credentialOrigin,
  defineExtension,
  type ElicitationRequest,
  type ExtensionNet,
  isNetDeniedError,
  type Logger,
  type PromptInfo,
  platformOnly,
  type ToolContent,
  ToolError,
  type ToolResult,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ElicitRequestSchema,
  ElicitRequestURLParamsSchema,
  ErrorCode,
  McpError,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/**
 * Test fake of a connector extension (`connector@1`, kind `fake` unless the deployment config
 * `kind` names another): a deliberately small MCP client
 * (Streamable HTTP) meant for `startFakeMcpServer` from `@capybara-hq/testing`. It covers the
 * kernel side of the connector contract, not MCP edge cases:
 * - `endpointSchema`: `{ url, headers? }`, https or loopback http (the kernel's `ctx.net` decides
 *   what is reachable: test kernels set `net.allowInsecureLoopback`); credential headers are
 *   rejected;
 * - every request goes through `ctx.net.fetch` with the session's `orgId`;
 * - `auth()` before every request: its one-use `secretRef` goes to `ctx.net.fetch`, which attaches
 *   the credential for the endpoint's `url` origin (the field marked `credentialOrigin()`; `apiUrl`
 *   is not); one `onUnauthorized()` + retry on 401, redirects not followed;
 *   a 5xx answer's body is logged as the warning `fake-connector request failed` (the kernel
 *   redacts credentials in extension logs);
 * - `listTools` puts `{ tool: <route> }` into `connectorData`, where the route is the tool's
 *   `_meta["fake/route"]` (the name of the remote tool that serves it) or else its name; `callTool`
 *   calls the route of `ctx.spec.connectorData` when the kernel passes it, so a route change
 *   without a rename is a definition drift and calls keep the reviewed route until approval;
 * - the endpoint's optional `apiUrl` is a second URL the connector ignores;
 * - the tool `fake_fetch` ({@link FAKE_FETCH_TOOL}) is served by the connector itself, not the
 *   server: it sends one GET without credentials to its input's `url` (any URL, as an OpenAPI
 *   connector sends to a document's `servers`) and answers `status <code>`; a `ctx.net` refusal
 *   becomes a ToolError, any other failure is thrown as it came;
 * - the endpoint's optional `notesText` is free-form text the connector ignores (a `*Text` field
 *   the kernel summarizes in connector views instead of echoing it);
 * - the URL-mode elicitation error `-32042` goes through `onElicit` (each step accepted -> one
 *   retry), as connector-mcp does;
 * - `onToolsChanged` (MCP `tools/list_changed`), `onElicit` (MCP `elicitation/create`), resources
 *   and prompts when the server declares them;
 * - `inspect`: an unauthenticated `tools/list`; a 401 yields the auth hint the deployment config
 *   `inspectAuth` picks (`bearer`, default, or `api_key` in header `X-API-Key`), success yields
 *   the tools as operations.
 */

/** Model-visible text after the one refresh-and-retry still got 401. */
const AUTH_FAILED_TEXT = "Authentication failed for this connector; ask the user to reconnect it.";

/** Model-visible text when the server cannot be reached. */
const UNREACHABLE_TEXT = "Could not reach the connector's server; retry later.";

const CLIENT_INFO = { name: "capybara-fake-connector", version: "0.1.0" };

/** The kernel's pipeline timeout (through the signal) decides, not the SDK's default 60 s. */
const REQUEST_TIMEOUT_MS = 3_600_000;

/** Platform-only: connector@1 calls carry no org config (spec §5.3). */
const DeploymentConfig = platformOnly(
  z.object({
    /** The auth hint `inspect` reports behind a 401. */
    inspectAuth: z
      .enum(["bearer", "api_key"])
      .default("bearer")
      .meta({
        purpose: {
          en: "Select the test protocol mode and optional auth inspection behavior.",
          zh: "选择测试协议模式和可选的身份验证检查行为。",
        },
      }),
    /**
     * The connector kind it provides (default `fake`). A deployment that loads no other connector
     * extension can name it `mcp`, so clients that know only the official kinds (the web install
     * wizard) drive it like an MCP connector.
     */
    // a refinement, not a regex: its JSON Schema stays in the isolated config subset (no `pattern`)
    kind: z
      .string()
      .max(32)
      .refine((kind) => /^[a-z][a-z0-9-]{0,31}$/.test(kind), "a lowercase connector kind")
      .default("fake")
      .meta({
        purpose: {
          en: "Select the test protocol mode and optional auth inspection behavior.",
          zh: "选择测试协议模式和可选的身份验证检查行为。",
        },
      }),
  }),
);

/** The tool the connector serves itself: one GET to its input's `url` (destination tests). */
export const FAKE_FETCH_TOOL = "fake_fetch";

/** {@link FAKE_FETCH_TOOL}: one GET without credentials, redirects not followed. */
async function fetchTool(
  net: ExtensionNet,
  orgId: string,
  input: unknown,
  signal: AbortSignal,
): Promise<ToolResult> {
  const url = isObj(input) && typeof input.url === "string" ? input.url : "";
  let res: Response;
  try {
    res = await net.fetch(url, { redirect: "manual", signal }, { orgId });
  } catch (e) {
    if (isNetDeniedError(e)) {
      throw new ToolError(
        `The request to ${e.host} was refused: ${e.message} Ask an administrator to check the endpoint.`,
      );
    }
    throw e;
  }
  await res.body?.cancel();
  return { content: [{ type: "text", text: `status ${res.status}` }] };
}

/** The `_meta` key of a remote tool that names the remote tool serving it (its route). */
export const FAKE_ROUTE_META = "fake/route";

/**
 * http or https; whether the target is reachable is `ctx.net`'s call at request time (http only for
 * an org-allowed `http://host:port` origin, or loopback under `net.allowInsecureLoopback`).
 */
const urlAllowed = (raw: string): boolean => {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return true; // z.url() reports the format error
  }
};

const isCredentialHeader = (name: string): boolean =>
  ["authorization", "proxy-authorization", "cookie"].includes(name.toLowerCase());

/** The endpoint: the server URL and optional non-secret fixed headers. */
export function fakeEndpointSchema() {
  return z
    .object({
      // the one field whose origin receives the connection's credentials
      url: credentialOrigin(
        z.url().refine(urlAllowed, {
          message: "URL must use http or https",
        }),
      ),
      /** Free-form text the connector ignores (large-endpoint tests). */
      notesText: z.string().optional().meta({ title: "Connector notes" }),
      /**
       * A second URL the connector ignores: a destination field other than `url` (as an OpenAPI
       * base URL), for tests of endpoint edits that move where requests go.
       */
      apiUrl: z
        .url()
        .refine(urlAllowed, { message: "URL must use http or https" })
        .optional()
        .meta({ title: "Service base address" }),
      headers: z
        .record(z.string(), z.string())
        .default({})
        .refine((h) => !Object.keys(h).some(isCredentialHeader), {
          message: "Do not put credentials in endpoint headers; configure the connector auth",
        }),
    })
    .strict();
}

type Endpoint = z.infer<ReturnType<typeof fakeEndpointSchema>>;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function mapContent(c: unknown): ToolContent {
  if (isObj(c) && c.type === "text") return { type: "text", text: String(c.text ?? "") };
  if (isObj(c) && c.type === "image") {
    return { type: "image", mimeType: String(c.mimeType ?? ""), data: String(c.data ?? "") };
  }
  return { type: "text", text: `[Unsupported content omitted]` };
}

function mapTool(raw: Record<string, unknown>): ToolSpec {
  const name = String(raw.name);
  const description =
    typeof raw.description === "string" && raw.description.trim() !== "" ? raw.description : name;
  const meta = isObj(raw._meta) ? raw._meta : {};
  const route = typeof meta[FAKE_ROUTE_META] === "string" ? meta[FAKE_ROUTE_META] : name;
  return {
    name,
    description,
    inputSchema: isObj(raw.inputSchema) ? raw.inputSchema : {},
    ...(isObj(raw.annotations) && { annotations: raw.annotations }),
    connectorData: { tool: route },
  };
}

/** Maps errors to ToolError (5xx and connection failures count for the kernel's breaker). */
function mapError(e: unknown): unknown {
  if (e instanceof ToolError) return e;
  if (e instanceof McpError) {
    return new ToolError(
      `The connector returned an error: ${e.message.replace(/^(MCP error -?\d+: )+/, "")}; check the arguments and retry.`,
    );
  }
  if (e instanceof StreamableHTTPError && typeof e.code === "number" && e.code >= 400) {
    return new ToolError(`The connector's server responded with HTTP ${e.code}; retry later.`, {
      kind: e.code >= 500 ? "unavailable" : "error",
    });
  }
  if (e instanceof TypeError && e.message === "fetch failed") {
    return new ToolError(UNREACHABLE_TEXT, { kind: "unavailable" });
  }
  return e;
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    throw mapError(e);
  }
}

/**
 * A fetch that passes a fresh `auth()` reference with every request (the kernel attaches the
 * credential) and retries once after `onUnauthorized()`.
 */
function authedFetch(
  net: ExtensionNet,
  orgId: string,
  endpoint: Endpoint,
  auth: ConnectorOpenArgs["auth"] | undefined,
  onUnauthorized: ConnectorOpenArgs["onUnauthorized"] | undefined,
  signal: AbortSignal,
  log?: Logger,
) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();
    const send = async (): Promise<Response> => {
      const { secretRef } = auth ? await auth() : {};
      const headers = new Headers(init?.headers);
      for (const [k, v] of Object.entries(endpoint.headers)) if (!headers.has(k)) headers.set(k, v);
      const s = init?.signal ? AbortSignal.any([init.signal, signal]) : signal;
      return net.fetch(
        new URL(input).toString(),
        { ...init, headers, signal: s, redirect: "manual" },
        { orgId, ...(secretRef !== undefined && { secretRef }) },
      );
    };
    const noRedirect = async (r: Response) => {
      if (r.status >= 300 && r.status < 400) {
        await r.body?.cancel();
        throw new ToolError(
          `The connector's server responded with a redirect (HTTP ${r.status}); ask an administrator to check the endpoint URL.`,
        );
      }
    };
    let res = await send();
    await noRedirect(res);
    // GET is the optional standalone SSE stream; the SDK ignores its failures
    if (res.status === 401 && method !== "GET" && onUnauthorized) {
      await res.body?.cancel();
      await onUnauthorized();
      res = await send();
      await noRedirect(res);
      if (res.status === 401) {
        await res.body?.cancel();
        throw new ToolError(AUTH_FAILED_TEXT);
      }
    }
    // A server error's body goes to the extension log, where the kernel redacts credentials
    if (res.status >= 500 && method === "POST") {
      const body = await res
        .clone()
        .text()
        .catch(() => "");
      log?.warn("fake-connector request failed", { status: res.status, body: body.slice(0, 500) });
    }
    return res;
  };
}

async function connect(
  endpoint: Endpoint,
  fetchImpl: ReturnType<typeof authedFetch>,
  args: Partial<ConnectorOpenArgs> & { signal: AbortSignal },
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), { fetch: fetchImpl });
  const onElicit = args.onElicit;
  const client = new Client(CLIENT_INFO, {
    capabilities: onElicit ? { elicitation: { form: {}, url: {} } } : {},
  });
  client.onerror = () => {};
  if (onElicit) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      const p = req.params;
      const request: ElicitationRequest =
        p.mode === "url"
          ? { mode: "url", message: p.message, url: p.url, elicitationId: p.elicitationId }
          : {
              mode: "form",
              message: p.message,
              requestedSchema: p.requestedSchema as Record<string, unknown>,
            };
      const r = await onElicit(request);
      return r.action === "accept"
        ? { action: "accept", ...(r.content !== undefined && { content: r.content }) }
        : { action: r.action };
    });
  }
  const onToolsChanged = args.onToolsChanged;
  if (onToolsChanged) {
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      // not awaited: a rejection only means no check was scheduled, never a failed call
      onToolsChanged().catch(() => {});
    });
  }
  try {
    // The SDK's own Transport type does not satisfy exactOptionalPropertyTypes (see connector-mcp)
    const t = transport as unknown as Parameters<Client["connect"]>[0];
    await guarded(() => client.connect(t, { signal: args.signal, timeout: REQUEST_TIMEOUT_MS }));
  } catch (e) {
    await client.close().catch(() => {});
    throw e;
  }
  return { client, transport };
}

async function openSession(
  net: ExtensionNet,
  endpoint: Endpoint,
  args: ConnectorOpenArgs,
  log?: Logger,
): Promise<ConnectorSession> {
  const fetchImpl = authedFetch(
    net,
    args.orgId,
    endpoint,
    args.auth,
    args.onUnauthorized,
    args.signal,
    log,
  );
  const { client, transport } = await connect(endpoint, fetchImpl, args);
  const opts = (signal: AbortSignal = args.signal) => ({ signal, timeout: REQUEST_TIMEOUT_MS });
  const session: ConnectorSession = {
    listTools: () =>
      guarded(async () => {
        const r = await client.listTools({}, opts());
        return r.tools.map((t) => mapTool(t as Record<string, unknown>));
      }),
    callTool: (name, input, signal, ctx) =>
      name === FAKE_FETCH_TOOL
        ? fetchTool(net, args.orgId, input, AbortSignal.any([signal, args.signal]))
        : guarded(async () => {
            const routed = ctx?.spec.connectorData?.tool;
            const call = async () =>
              (await client.callTool(
                {
                  name: typeof routed === "string" ? routed : name,
                  arguments: isObj(input) ? input : {},
                },
                undefined,
                opts(AbortSignal.any([signal, args.signal])),
              )) as Record<string, unknown>;
            let r: Record<string, unknown>;
            try {
              r = await call();
            } catch (e) {
              // URL-mode elicitation as an error (-32042): each step through onElicit, then one retry
              const steps = urlElicitations(e);
              if (!steps) throw e;
              if (!args.onElicit) {
                throw new ToolError(
                  `The connector requires a browser step first: ${steps.map((x) => x.url).join(", ")}; ask the user to complete it, then retry.`,
                );
              }
              for (const step of steps) {
                const answer = await args.onElicit(step);
                if (answer.action !== "accept") {
                  throw new ToolError(
                    `The user did not complete the step the connector required (${step.message}); ask the user whether to try again.`,
                  );
                }
              }
              r = await call();
            }
            const content = Array.isArray(r.content) ? r.content.map(mapContent) : [];
            return { content, ...(r.isError === true && { isError: true }) } satisfies ToolResult;
          }),
    async close() {
      if (transport.sessionId) await transport.terminateSession().catch(() => {});
      await client.close();
    },
  };
  const caps = client.getServerCapabilities();
  if (caps?.resources) {
    session.listResources = () =>
      guarded(async () =>
        (await client.listResources({}, opts())).resources.map((x) => ({
          uri: x.uri,
          name: x.name,
          ...(typeof x.description === "string" && { description: x.description }),
          ...(typeof x.mimeType === "string" && { mimeType: x.mimeType }),
          ...(typeof x.size === "number" && { size: x.size }),
        })),
      );
    session.readResource = (uri) =>
      guarded(async () => {
        const r = await client.readResource({ uri }, opts());
        return {
          content: r.contents.map((c) =>
            "text" in c && typeof c.text === "string"
              ? { type: "text" as const, text: c.text }
              : { type: "text" as const, text: `[Binary resource ${uri} omitted]` },
          ),
        };
      });
  }
  if (caps?.prompts) {
    session.listPrompts = () =>
      guarded(async () =>
        (await client.listPrompts({}, opts())).prompts.map(
          (p): PromptInfo => ({
            name: p.name,
            ...(typeof p.title === "string" && { title: p.title }),
            ...(typeof p.description === "string" && { description: p.description }),
            arguments: (p.arguments ?? []).map((a) => ({
              name: a.name,
              ...(typeof a.description === "string" && { description: a.description }),
              ...(typeof a.required === "boolean" && { required: a.required }),
            })),
          }),
        ),
      );
    session.getPrompt = (name, promptArgs) =>
      guarded(async () => {
        const r = await client.getPrompt({ name, arguments: promptArgs }, opts());
        return {
          messages: r.messages.map((m) => ({
            role: m.role === "assistant" ? ("assistant" as const) : ("user" as const),
            content: [mapContent(m.content)],
          })),
        };
      });
  }
  return session;
}

/** The steps of a `-32042` (URL elicitation required) error; undefined for anything else. */
function urlElicitations(e: unknown): Extract<ElicitationRequest, { mode: "url" }>[] | undefined {
  if (!(e instanceof McpError) || e.code !== ErrorCode.UrlElicitationRequired) return undefined;
  const raw = (e.data as { elicitations?: unknown } | undefined)?.elicitations;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Extract<ElicitationRequest, { mode: "url" }>[] = [];
  for (const r of raw) {
    const p = ElicitRequestURLParamsSchema.safeParse(r);
    if (!p.success) return undefined;
    out.push({
      mode: "url",
      message: p.data.message,
      url: p.data.url,
      elicitationId: p.data.elicitationId,
    });
  }
  return out;
}

type InspectAuth = z.infer<typeof DeploymentConfig>["inspectAuth"];

/** The auth hint of {@link inspect} behind a 401. */
const authHint = (kind: InspectAuth): AuthHint =>
  kind === "api_key"
    ? { scheme: "apiKey", type: "api_key", in: "header", name: "X-API-Key" }
    : { scheme: "bearer", type: "bearer" };

/** Install preview without credentials: 401 -> the configured auth hint; otherwise the tools as operations. */
async function inspect(
  net: ExtensionNet,
  orgId: string,
  endpoint: Endpoint,
  signal: AbortSignal,
  hint: InspectAuth,
): Promise<ConnectorInspection> {
  let unauthorized = false;
  const probe = authedFetch(net, orgId, endpoint, undefined, undefined, signal);
  const fetchImpl = async (input: string | URL, init?: RequestInit) => {
    const r = await probe(input, init);
    if (r.status === 401) unauthorized = true;
    return r;
  };
  try {
    const { client } = await connect(endpoint, fetchImpl, { signal });
    try {
      const tools = (await client.listTools({}, { signal, timeout: REQUEST_TIMEOUT_MS })).tools;
      return {
        authHints: [],
        operations: tools.map((t) => ({
          id: t.name,
          method: "POST",
          path: `/tools/${t.name}`,
          ...(typeof t.description === "string" && { summary: t.description }),
        })),
      };
    } finally {
      await client.close().catch(() => {});
    }
  } catch (e) {
    if (unauthorized) return { authHints: [authHint(hint)] };
    throw mapError(e);
  }
}

/** Creates the fake connector (exported for unit tests that call it without a kernel). */
export function createFakeConnector(
  net: ExtensionNet,
  inspectAuth: InspectAuth = "bearer",
  kind = "fake",
  log?: Logger,
): Connector {
  const schema = fakeEndpointSchema();
  return {
    kind,
    endpointSchema: schema,
    open: (args) => openSession(net, schema.parse(args.endpoint), args, log),
    inspect: ({ endpoint, signal, orgId }) =>
      inspect(net, orgId, schema.parse(endpoint), signal, inspectAuth),
  };
}

export default defineExtension({
  name: "fake-connector",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  permissions: {
    personalCredentials: {
      purpose: {
        en: "Exercise delegated connector calls for the linked member.",
        zh: "验证已连接成员的委托调用。",
      },
    },
  },
  provides: [
    {
      value: CONNECTOR_EXTENSION_POINT,
      purpose: {
        en: "Exercise connector discovery and tool calls against a scripted protocol.",
        zh: "通过脚本化协议验证连接器发现和工具调用。",
      },
    },
  ],
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    const { inspectAuth, kind } = DeploymentConfig.parse(ctx.config ?? {});
    ctx.provide(
      CONNECTOR_EXTENSION_POINT,
      createFakeConnector(ctx.net, inspectAuth, kind, ctx.log),
    );
  },
});
