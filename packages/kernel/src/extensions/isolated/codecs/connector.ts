import {
  CONNECTOR_EXTENSION_POINT,
  type ConnectorInspection,
  type ConnectorSession,
  type ElicitationRequest,
  type ElicitationResponse,
  type PromptInfo,
  type RenderedPrompt,
  ToolError,
  type ToolResult,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { ISOLATED_CALL_TIMEOUT_MS } from "../lane-limits.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { CODEC_CONTROL_BYTES } from "./framing.js";
import { CODEC_RPC_CEILING_MS, codecValue, type ExtensionCodec } from "./index.js";

/**
 * `connector@1` over the isolated RPC (plan task 3.2d). A connector session lives in the child
 * that opened it: the kernel pins the session to that lane (a session lease, lanes.ts) and drives
 * it by a 32-byte handle, one invocation per call. Plugin code keeps whole arrays; the child caches
 * each list per handle and the kernel pulls pages that each fit one Control frame. A result too
 * large for one frame is pulled the same way, in chunks. No credential ever crosses: `auth()` is a
 * kernel callback that answers with a one-use reference (`ccr_…`), claimed by the broker's fetch.
 */
export const connectorCodec = {
  point: CONNECTOR_EXTENSION_POINT,
  methods: {
    open: { maxTimeoutMs: CODEC_RPC_CEILING_MS },
    list: { maxTimeoutMs: CODEC_RPC_CEILING_MS },
    callTool: { maxTimeoutMs: CODEC_RPC_CEILING_MS },
    readResource: { maxTimeoutMs: CODEC_RPC_CEILING_MS },
    getPrompt: { maxTimeoutMs: CODEC_RPC_CEILING_MS },
    read: { maxTimeoutMs: CODEC_RPC_CEILING_MS },
    // `close()` waits at most a second for the child, as the in-process close wait
    close: { maxTimeoutMs: 1_000 },
    inspect: { maxTimeoutMs: CODEC_RPC_CEILING_MS },
  },
} as const satisfies ExtensionCodec;

export type ConnectorMethod = keyof typeof connectorCodec.methods;

/** The child's callback ids of the `connector@1` descriptor (one per codec method). */
export const CONNECTOR_CALLBACKS = {
  open: "connector.open",
  list: "connector.list",
  callTool: "connector.callTool",
  readResource: "connector.readResource",
  getPrompt: "connector.getPrompt",
  read: "connector.read",
  close: "connector.close",
  inspect: "connector.inspect",
} as const satisfies Record<ConnectorMethod, string>;

/** The broker method a child calls to run a kernel-issued session callback (`auth`, …). */
export const CONNECTOR_CALLBACK_METHOD = "connector.callback";

/**
 * How long a child keeps a session (or an inspection) it opened: the largest operation deadline.
 * The kernel's session lease never outlives it ({@link ISOLATED_CALL_TIMEOUT_MS}).
 */
export const CONNECTOR_SESSION_MAX_MS = ISOLATED_CALL_TIMEOUT_MS;

/** Sessions one lane may hold at once (each is pinned by a kernel lease, which is admitted). */
export const CONNECTOR_SESSIONS_PER_LANE = 64;

/** The bytes of one page's items: what fits one Control frame with its envelope. */
export const CONNECTOR_PAGE_BYTES = CODEC_CONTROL_BYTES - 32 * 1024;

/** The bytes of one result chunk (base64 in the reply, so 4/3 of this crosses). */
export const CONNECTOR_CHUNK_BYTES = 128 * 1024;

/** The largest `callTool` / `readResource` / `getPrompt` result, as JSON. */
export const CONNECTOR_RESULT_BYTES = 16 * 1024 * 1024;

/** The largest endpoint value, as JSON. */
export const CONNECTOR_ENDPOINT_BYTES = 64 * 1024;

/** The longest ToolError message that crosses from the child. */
export const CONNECTOR_ERROR_MAX = 2_000;

export type ConnectorList = "tools" | "resources" | "prompts" | "operations";

/**
 * The catalog caps: how many entries, and how many bytes in all, a list may have. A list past a cap
 * is refused with an actionable error, never truncated (a partial tool list would read as removed
 * tools in a drift check).
 */
export const CONNECTOR_LIST_LIMITS: Record<ConnectorList, { items: number; bytes: number }> = {
  tools: { items: 1_000, bytes: 8 * 1024 * 1024 },
  resources: { items: 2_000, bytes: 4 * 1024 * 1024 },
  prompts: { items: 1_000, bytes: 4 * 1024 * 1024 },
  operations: { items: 5_000, bytes: 4 * 1024 * 1024 },
};

const LIST_LABELS: Record<ConnectorList, string> = {
  tools: "tools",
  resources: "resources",
  prompts: "prompts",
  operations: "operations",
};

const HANDLE_RE = /^[A-Za-z0-9_-]{43}$/;
const handle = z.string().regex(HANDLE_RE);
const orgId = z.string().min(1).max(256);
const cursor = z.string().min(1).max(64);
const listName = z.enum(["tools", "resources", "prompts", "operations"]);
const errorKind = z.enum(["error", "unavailable"]);

/** Whether a value has the shape of a session handle (32 random bytes, base64url). */
export function isConnectorHandle(value: unknown): value is string {
  return typeof value === "string" && HANDLE_RE.test(value);
}

/** The JSON size of a value in bytes; undefined when it does not serialize. */
export function jsonBytes(value: unknown): number | undefined {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return undefined;
  }
  return json === undefined ? undefined : Buffer.byteLength(json, "utf8");
}

const bounded = (max: number) =>
  z.unknown().refine((value) => {
    const bytes = jsonBytes(value);
    return bytes !== undefined && bytes <= max;
  });

// ---------------------------------------------------------------------------------------------
// Requests (kernel → child), parsed again by the child.

const callbacks = z.strictObject({
  auth: handle,
  unauthorized: handle,
  elicit: handle.optional(),
  toolsChanged: handle.optional(),
});

const requests = {
  open: z.strictObject({
    orgId,
    endpoint: bounded(CONNECTOR_ENDPOINT_BYTES),
    callbacks,
  }),
  list: z.strictObject({ orgId, handle, list: listName, cursor: cursor.optional() }),
  callTool: z.strictObject({
    orgId,
    handle,
    name: z.string().min(1).max(256),
    input: bounded(CONNECTOR_PAGE_BYTES),
    spec: bounded(CONNECTOR_PAGE_BYTES).optional(),
  }),
  readResource: z.strictObject({ orgId, handle, uri: z.string().min(1).max(8_192) }),
  getPrompt: z.strictObject({
    orgId,
    handle,
    name: z.string().min(1).max(256),
    args: z.record(z.string().max(256), z.string().max(65_536)).refine((record) => {
      const bytes = jsonBytes(record);
      return Object.keys(record).length <= 64 && bytes !== undefined && bytes <= 128 * 1024;
    }),
  }),
  read: z.strictObject({
    orgId,
    handle,
    stream: cursor,
    offset: z.number().int().min(0).max(CONNECTOR_RESULT_BYTES),
  }),
  close: z.strictObject({ orgId, handle }),
  inspect: z.strictObject({ orgId, endpoint: bounded(CONNECTOR_ENDPOINT_BYTES) }),
} as const satisfies Record<ConnectorMethod, z.ZodType>;

export type ConnectorRequest<M extends ConnectorMethod> = z.infer<(typeof requests)[M]>;

/** A request as the child reads it: any deviation is `invalid`. */
export function connectorRequest<M extends ConnectorMethod>(
  method: M,
  value: unknown,
): ConnectorRequest<M> {
  return codecValue(requests[method] as unknown as z.ZodType<ConnectorRequest<M>>, value);
}

// ---------------------------------------------------------------------------------------------
// Replies (child → kernel). Every reply is either the method's value or a ToolError the plugin
// threw ({ error }): its English message is the model-facing text, as in process.

const errorReply = z.strictObject({
  error: z.strictObject({ message: z.string().max(CONNECTOR_ERROR_MAX), kind: errorKind }),
});

/** A ToolError the plugin threw, as it crosses: its message and kind, nothing else. */
export function connectorErrorReply(error: Pick<ToolError, "message" | "kind">) {
  return {
    error: {
      message: String(error.message).slice(0, CONNECTOR_ERROR_MAX),
      kind: error.kind === "unavailable" ? ("unavailable" as const) : ("error" as const),
    },
  };
}

function rethrow(value: unknown): void {
  const failure = errorReply.safeParse(value);
  if (failure.success) {
    throw new ToolError(failure.data.error.message, { kind: failure.data.error.kind });
  }
}

const has = z.strictObject({
  listResources: z.boolean(),
  readResource: z.boolean(),
  listPrompts: z.boolean(),
  getPrompt: z.boolean(),
});

/** `open`'s reply: the handle and the optional session methods the plugin offers. */
export function connectorOpenReply(value: unknown): { handle: string; has: z.infer<typeof has> } {
  rethrow(value);
  return codecValue(z.strictObject({ handle, has }), value);
}

const authHint = z.looseObject({
  scheme: z.string().max(256),
  type: z.enum(["bearer", "basic", "api_key", "oauth_client", "oauth_code"]),
});

/** `inspect`'s reply: an inspection handle (its operations are paged), and the auth hints. */
export function connectorInspectReply(value: unknown): {
  handle: string;
  authHints: ConnectorInspection["authHints"];
  operations: boolean;
} {
  rethrow(value);
  const reply = codecValue(
    z.strictObject({
      handle,
      authHints: z.array(authHint).max(64),
      operations: z.boolean(),
    }),
    value,
  );
  if ((jsonBytes(reply.authHints) ?? Infinity) > CONNECTOR_PAGE_BYTES) {
    throw new IsolatedRpcError("invalid");
  }
  return reply as {
    handle: string;
    authHints: ConnectorInspection["authHints"];
    operations: boolean;
  };
}

const page = z.strictObject({ items: z.array(z.unknown()).max(10_000), next: cursor.optional() });
const tooLarge = z.strictObject({ tooLarge: z.literal(true) });

/** One page as the child replies: its items, or `tooLarge` (an entry larger than any page). */
export type ConnectorPage = { items: unknown[]; next?: string } | { tooLarge: true };

const ITEMS: Record<ConnectorList, z.ZodType> = {
  // the existing shape checks of the kernel's snapshot (toolIssue) run on the assembled list
  tools: z.looseObject({ name: z.string().min(1).max(256) }),
  resources: z.looseObject({
    uri: z.string().min(1).max(8_192),
    name: z.string().max(1_024),
    description: z.string().max(16_384).optional(),
    mimeType: z.string().max(256).optional(),
    size: z.number().min(0).optional(),
  }),
  prompts: z.looseObject({
    name: z.string().min(1).max(256),
    title: z.string().max(1_024).optional(),
    description: z.string().max(16_384).optional(),
    arguments: z
      .array(
        z.looseObject({
          name: z.string().min(1).max(256),
          description: z.string().max(4_096).optional(),
          required: z.boolean().optional(),
        }),
      )
      .max(64),
  }),
  operations: z.looseObject({
    id: z.string().min(1).max(512),
    method: z.string().min(1).max(16),
    path: z.string().max(4_096),
    summary: z.string().max(16_384).optional(),
  }),
};

export type ConnectorListItem<L extends ConnectorList> = L extends "tools"
  ? ToolSpec
  : L extends "resources"
    ? Awaited<ReturnType<NonNullable<ConnectorSession["listResources"]>>>[number]
    : L extends "prompts"
      ? PromptInfo
      : NonNullable<ConnectorInspection["operations"]>[number];

/**
 * Assembles a paged list on the kernel side: validates every item with the existing shapes and
 * enforces the catalog caps ({@link CONNECTOR_LIST_LIMITS}). A list past a cap, an entry larger
 * than one page, or a cursor that does not move is refused with an actionable error.
 */
export class ConnectorListAssembly<L extends ConnectorList> {
  readonly items: ConnectorListItem<L>[] = [];
  private bytes = 0;
  private readonly cursors = new Set<string>();

  constructor(
    private readonly list: L,
    private readonly limits = CONNECTOR_LIST_LIMITS[list],
  ) {}

  /** Adds one page; returns the cursor of the next page, or undefined when the list is complete. */
  add(value: unknown): string | undefined {
    rethrow(value);
    const label = LIST_LABELS[this.list];
    if (tooLarge.safeParse(value).success) {
      throw new ToolError(
        `The connector listed ${label} with an entry larger than ${CONNECTOR_PAGE_BYTES / 1024} KiB; shorten that entry's description or schema on the remote service, then retry.`,
      );
    }
    const reply = codecValue(page, value);
    for (const item of reply.items) {
      const bytes = jsonBytes(item);
      if (bytes === undefined || bytes > CONNECTOR_PAGE_BYTES)
        throw new IsolatedRpcError("invalid");
      this.bytes += bytes;
      if (this.items.length >= this.limits.items) {
        throw new ToolError(
          `The connector listed more than ${this.limits.items} ${label}, the most the kernel accepts; reduce what the remote service exposes (or the endpoint's selection), then retry.`,
        );
      }
      if (this.bytes > this.limits.bytes) {
        throw new ToolError(
          `The connector's ${label} add up to more than ${this.limits.bytes / (1024 * 1024)} MiB, the most the kernel accepts; reduce what the remote service exposes (or the endpoint's selection), then retry.`,
        );
      }
      this.items.push(codecValue(ITEMS[this.list], item) as ConnectorListItem<L>);
    }
    if (reply.next === undefined) return undefined;
    // a cursor that repeats would page forever: the child must move on
    if (this.cursors.has(reply.next) || reply.items.length === 0) {
      throw new IsolatedRpcError("invalid");
    }
    this.cursors.add(reply.next);
    return reply.next;
  }
}

/**
 * The child's side of paging: the page of `items` starting at `offset`, as many entries as fit
 * {@link CONNECTOR_PAGE_BYTES}; `tooLarge` when the first entry alone does not.
 */
export function connectorPage(
  items: readonly unknown[],
  offset: number,
): { items: unknown[]; end: number } | { tooLarge: true } {
  const out: unknown[] = [];
  let bytes = 0;
  let at = offset;
  for (; at < items.length; at++) {
    const size = jsonBytes(items[at]);
    if (size === undefined || size > CONNECTOR_PAGE_BYTES) {
      if (out.length === 0) return { tooLarge: true };
      break;
    }
    // 1 byte for the separating comma
    if (bytes + size + 1 > CONNECTOR_PAGE_BYTES) break;
    bytes += size + 1;
    out.push(items[at]);
  }
  return { items: out, end: at };
}

// ---------------------------------------------------------------------------------------------
// Results: a ToolResult (callTool, readResource) or a RenderedPrompt (getPrompt), in one reply
// when it fits a page, otherwise as a stream the kernel reads in chunks.

const resultReply = z.union([
  z.strictObject({ result: z.unknown() }),
  z.strictObject({
    stream: z.strictObject({
      id: cursor,
      bytes: z.number().int().min(1).max(CONNECTOR_RESULT_BYTES),
    }),
  }),
]);

/** A result reply: the value itself, or the stream to read it from. */
export function connectorResultReply(
  value: unknown,
): { result: unknown } | { stream: { id: string; bytes: number } } {
  rethrow(value);
  return codecValue(resultReply, value) as
    | { result: unknown }
    | { stream: { id: string; bytes: number } };
}

/** The child's reply for a result: inline when it fits a page, otherwise a stream it keeps. */
export function connectorResultOrStream(
  value: unknown,
  keep: (bytes: Uint8Array) => string,
): { result: unknown } | { stream: { id: string; bytes: number } } {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new IsolatedRpcError("invalid");
  }
  if (json === undefined) throw new IsolatedRpcError("invalid");
  const bytes = Buffer.from(json, "utf8");
  if (bytes.byteLength > CONNECTOR_RESULT_BYTES) throw new IsolatedRpcError("overloaded");
  if (bytes.byteLength <= CONNECTOR_PAGE_BYTES) return { result: value };
  return { stream: { id: keep(bytes), bytes: bytes.byteLength } };
}

const chunkReply = z.strictObject({
  chunk: z
    .string()
    .min(1)
    .max(Math.ceil(CONNECTOR_CHUNK_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
});

/** Reads a streamed result through `read(offset)` and checks its declared size exactly. */
export async function readConnectorStream(
  bytes: number,
  read: (offset: number) => Promise<unknown>,
): Promise<unknown> {
  const out = new Uint8Array(bytes);
  let offset = 0;
  while (offset < bytes) {
    const reply = await read(offset);
    rethrow(reply);
    const chunk = Buffer.from(codecValue(chunkReply, reply).chunk, "base64");
    if (
      chunk.byteLength === 0 ||
      chunk.byteLength > CONNECTOR_CHUNK_BYTES ||
      offset + chunk.byteLength > bytes
    ) {
      throw new IsolatedRpcError("invalid");
    }
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(out));
  } catch {
    throw new IsolatedRpcError("invalid");
  }
}

/** The child's chunk of a kept stream at `offset`. */
export function connectorChunk(bytes: Uint8Array, offset: number): { chunk: string } {
  if (offset >= bytes.byteLength) throw new IsolatedRpcError("invalid");
  const end = Math.min(bytes.byteLength, offset + CONNECTOR_CHUNK_BYTES);
  return { chunk: Buffer.from(bytes.subarray(offset, end)).toString("base64") };
}

const toolContent = z.union([
  z.looseObject({ type: z.literal("text"), text: z.string() }),
  z.looseObject({
    type: z.literal("image"),
    mimeType: z.string().max(256),
    data: z.string(),
  }),
  z.looseObject({
    type: z.literal("resource_link"),
    uri: z.string().max(8_192),
    name: z.string().max(1_024).optional(),
    mimeType: z.string().max(256).optional(),
  }),
]);

const toolResult = z.looseObject({
  content: z.array(toolContent).max(1_000),
  isError: z.boolean().optional(),
});

const renderedPrompt = z.strictObject({
  description: z.string().max(16_384).optional(),
  messages: z
    .array(
      z.strictObject({
        role: z.enum(["user", "assistant"]),
        content: z.array(toolContent).max(1_000),
      }),
    )
    .max(1_000),
});

/** A ToolResult as the kernel accepts it from the child (the pipeline checks the rest). */
export const connectorToolResult = (value: unknown): ToolResult =>
  codecValue(toolResult, value) as ToolResult;

/** A RenderedPrompt as the kernel accepts it from the child. */
export const connectorRenderedPrompt = (value: unknown): RenderedPrompt =>
  codecValue(renderedPrompt, value) as RenderedPrompt;

// ---------------------------------------------------------------------------------------------
// Callbacks (child → kernel, as broker calls `connector.callback`).

const elicitation = z.union([
  z.strictObject({
    mode: z.literal("form"),
    message: z.string().max(16_384),
    requestedSchema: z
      .record(z.string(), z.unknown())
      .refine((schema) => (jsonBytes(schema) ?? Infinity) <= 64 * 1024),
  }),
  z.strictObject({
    mode: z.literal("url"),
    message: z.string().max(16_384),
    url: z.string().min(1).max(8_192),
    elicitationId: z.string().min(1).max(256),
  }),
]);

/** An elicitation the child relays from the remote, as the kernel accepts it. */
export const connectorElicitation = (value: unknown): ElicitationRequest =>
  codecValue(elicitation, value) as ElicitationRequest;

const formValue = z.union([
  z.string().max(65_536),
  z.number(),
  z.boolean(),
  z.array(z.string().max(65_536)).max(256),
]);
const elicitationResponse = z.union([
  z.strictObject({
    action: z.literal("accept"),
    content: z.record(z.string().max(256), formValue).optional(),
  }),
  z.strictObject({ action: z.literal("decline") }),
  z.strictObject({ action: z.literal("cancel") }),
]);

/** The kernel's answer to an elicitation, as the child accepts it. */
export const connectorElicitationResponse = (value: unknown): ElicitationResponse =>
  codecValue(elicitationResponse, value) as ElicitationResponse;

const credential = z.strictObject({
  secretRef: z
    .string()
    .regex(/^ccr_[A-Za-z0-9_-]{43}$/)
    .optional(),
});

/** `auth()`'s answer as the child accepts it: a connector reference or nothing, never a value. */
export const connectorCredential = (value: unknown): { secretRef?: string | undefined } =>
  codecValue(credential, value);
