import type { Node, ParsedFile } from "../source.js";

/** How the value of one option is judged. */
export type Judge =
  /** A fetch function: `ctx.net.fetch`, plugin code, or configUrlFetch over ctx.net. */
  | "fetch"
  /** ctx.net itself, or an object whose only `fetch` is a routed fetch. */
  | "net"
  /** A plugin-built object (lark's `httpInstance`). */
  | "instance"
  /** An AWS request handler: a plugin object or class instance with a `handle` method. */
  | "awsHandler"
  /** Explicit AWS credentials (no default chain, which calls the metadata service). */
  | "awsCredentials"
  /** MCP's `eventSourceInit`, whose own `fetch` overrides the transport's for the SSE stream. */
  | "eventSourceInit";

export interface Requirement {
  /** The option's key; `[name]` is a computed key of the symbol `name` exported by the SDK. */
  key: string;
  judge: Judge;
  /** Missing means the SDK's default (a finding); optional keys are judged only when present. */
  required: boolean;
}

export type Role =
  /** A client whose options are its `arg`-th argument. */
  | {
      kind: "client";
      arg: number;
      options: readonly Requirement[];
      /** A function called directly (`createRemoteJWKSet(…)`) rather than constructed with `new`. */
      call?: true;
    }
  /** Opens its own connection; only `permissions.fullAccess.rawEgress` covers it. */
  | { kind: "raw"; why: string }
  /** Values without a transport of their own (errors, commands, helpers). */
  | { kind: "inert" };

export interface RoutableSdk {
  /** The installed package name (from the resolved path, so an npm alias does not match). */
  matches(pkg: string): boolean;
  /** The role of an export (`default` for the default export); undefined when the lint does not know it. */
  role(exported: string): Role | undefined;
}

/** One file of the plugin's own server code. */
export interface OwnModule {
  parsed: ParsedFile;
  /** Resolves a module specifier of this file to a bundled input (an own file or a dependency). */
  resolve(spec: string): string | undefined;
}

/** An import of a routable SDK by an own file, with whether the imported module bundles egress. */
export interface SdkImport {
  module: OwnModule;
  spec: string;
  pkg: string;
  sdk: RoutableSdk;
  /** The imported module's bundled code reaches a raw transport. */
  bundlesEgress: boolean;
}

export interface Site {
  module: OwnModule;
  path: Node[];
  /** The SDK call being judged, for messages (`new OpenAI(…)`). */
  label: string;
  pkg: string;
  depth: number;
}

/** The label of a judged value for messages. */
export const WHAT: Record<Judge, string> = {
  fetch: "its transport",
  net: "the client passed to configUrlFetch",
  instance: "its transport instance",
  awsHandler: "its requestHandler",
  awsCredentials: "its credentials",
  eventSourceInit: "its eventSourceInit",
};

export const MAX_DEPTH = 6;

const INERT: Role = { kind: "inert" };
const FETCH: readonly Requirement[] = [{ key: "fetch", judge: "fetch", required: true }];

const API_ERRORS = [
  "APIError",
  "APIConnectionError",
  "APIConnectionTimeoutError",
  "APIUserAbortError",
  "AuthenticationError",
  "BadRequestError",
  "ConflictError",
  "InternalServerError",
  "NotFoundError",
  "PermissionDeniedError",
  "RateLimitError",
  "UnprocessableEntityError",
  "toFile",
];
const OPENAI_INERT = new Set([
  ...API_ERRORS,
  "OpenAIError",
  "ContentFilterFinishReasonError",
  "LengthFinishReasonError",
]);
const ANTHROPIC_INERT = new Set([...API_ERRORS, "AnthropicError"]);

/** jose exports that work on keys and tokens the plugin passes them and fetch nothing. */
const JOSE_LOCAL = new Set([
  "customFetch",
  "jwksCache",
  "errors",
  "base64url",
  "jwtVerify",
  "jwtDecrypt",
  "compactVerify",
  "flattenedVerify",
  "generalVerify",
  "compactDecrypt",
  "flattenedDecrypt",
  "generalDecrypt",
  "createLocalJWKSet",
  "importJWK",
  "importSPKI",
  "importPKCS8",
  "importX509",
  "exportJWK",
  "exportSPKI",
  "exportPKCS8",
  "decodeJwt",
  "decodeProtectedHeader",
  "calculateJwkThumbprint",
  "calculateJwkThumbprintUri",
  "generateKeyPair",
  "generateSecret",
  "SignJWT",
  "EncryptJWT",
  "UnsecuredJWT",
  "CompactSign",
  "FlattenedSign",
  "GeneralSign",
  "CompactEncrypt",
  "FlattenedEncrypt",
  "GeneralEncrypt",
  "EmbeddedJWK",
]);

const AWS_CLIENT_OPTIONS: readonly Requirement[] = [
  { key: "requestHandler", judge: "awsHandler", required: true },
  { key: "credentials", judge: "awsCredentials", required: true },
];

const AWS_HELPER_PACKAGES = new Set([
  "@aws-sdk/lib-storage",
  "@aws-sdk/s3-request-presigner",
  "@aws-sdk/s3-presigned-post",
]);
const AWS_HELPER_INERT = new Set([
  "Upload",
  "getSignedUrl",
  "createPresignedPost",
  "S3RequestPresigner",
]);

const LARK_INERT = new Set([
  "EventDispatcher",
  "CardActionHandler",
  "LoggerLevel",
  "AppType",
  "Domain",
]);

function openaiRole(name: string): Role | undefined {
  if (name === "default" || name === "OpenAI" || name === "AzureOpenAI") {
    return { kind: "client", arg: 0, options: FETCH };
  }
  return OPENAI_INERT.has(name) ? INERT : undefined;
}

function anthropicRole(name: string): Role | undefined {
  if (name === "default" || name === "Anthropic") {
    return { kind: "client", arg: 0, options: FETCH };
  }
  return ANTHROPIC_INERT.has(name) ? INERT : undefined;
}

function awsClientRole(name: string): Role | undefined {
  if (/^[A-Z][A-Za-z0-9]*Client$/.test(name)) {
    return { kind: "client", arg: 0, options: AWS_CLIENT_OPTIONS };
  }
  if (/^[A-Z][A-Za-z0-9]*Command$/.test(name) || /^paginate[A-Z]/.test(name)) {
    return INERT;
  }
  return undefined;
}

function mcpSdkRole(name: string): Role | undefined {
  if (name === "StreamableHTTPClientTransport") {
    return { kind: "client", arg: 1, options: FETCH };
  }
  if (name === "SSEClientTransport") {
    return {
      kind: "client",
      arg: 1,
      options: [...FETCH, { key: "eventSourceInit", judge: "eventSourceInit", required: false }],
    };
  }
  if (name === "WebSocketClientTransport") {
    return { kind: "raw", why: "opens its own WebSocket" };
  }
  if (name === "StdioClientTransport") {
    return { kind: "raw", why: "spawns a local process" };
  }
  return undefined;
}

function joseRole(name: string): Role | undefined {
  if (name === "createRemoteJWKSet") {
    return {
      kind: "client",
      arg: 1,
      call: true,
      options: [{ key: "[customFetch]", judge: "fetch", required: true }],
    };
  }
  return JOSE_LOCAL.has(name) ? INERT : undefined;
}

function larkRole(name: string): Role | undefined {
  if (name === "Client") {
    return {
      kind: "client",
      arg: 0,
      options: [{ key: "httpInstance", judge: "instance", required: true }],
    };
  }
  if (name === "WSClient") {
    return { kind: "raw", why: "opens its own WebSocket long connection" };
  }
  return LARK_INERT.has(name) ? INERT : undefined;
}

/** The SDKs with a supported route (the P1.2b route table). */
export const ROUTABLE_SDKS: readonly RoutableSdk[] = [
  {
    // SDK `fetch` option -> ctx.net.fetch
    matches: (pkg) => pkg === "openai",
    role: openaiRole,
  },
  {
    matches: (pkg) => pkg === "@anthropic-ai/sdk",
    role: anthropicRole,
  },
  {
    // a `requestHandler` backed by ctx.net, and explicit credentials (the default chain calls
    // the instance metadata service over node:http)
    matches: (pkg) => pkg.startsWith("@aws-sdk/client-"),
    role: awsClientRole,
  },
  {
    // Helpers that sign locally or send through the S3 client the plugin passes them (that
    // client's own construction is what is judged).
    matches: (pkg) => AWS_HELPER_PACKAGES.has(pkg),
    role: (name) => (AWS_HELPER_INERT.has(name) ? INERT : undefined),
  },
  {
    // MCP transport `fetch` option -> ctx.net.fetch (Streamable HTTP and its SSE fallback)
    matches: (pkg) => pkg === "@modelcontextprotocol/sdk",
    role: mcpSdkRole,
  },
  {
    // jose's remote key set: `createRemoteJWKSet(url, { [customFetch]: fn })`
    matches: (pkg) => pkg === "jose",
    role: joseRole,
  },
  {
    // the SDK's `httpInstance` -> an adapter over ctx.net.fetch
    matches: (pkg) => pkg === "@larksuiteoapi/node-sdk",
    role: larkRole,
  },
];

/** The package of a bare module specifier (`@scope/name/sub` -> `@scope/name`). */
export function packageOf(spec: string): string | undefined {
  if (spec.startsWith(".") || spec.startsWith("/") || /^[a-z]+:/i.test(spec)) return undefined;
  const [first, second] = spec.split("/");
  if (!first) return undefined;
  return first.startsWith("@") && second ? `${first}/${second}` : first;
}

export function routableSdk(pkg: string | undefined): RoutableSdk | undefined {
  return pkg === undefined ? undefined : ROUTABLE_SDKS.find((sdk) => sdk.matches(pkg));
}
