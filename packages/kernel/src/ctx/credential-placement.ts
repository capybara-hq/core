import type { CredentialPlacementDeclaration } from "@capybara-hq/plugin-sdk";

type Placement = CredentialPlacementDeclaration["placement"];
const MAX_BODY_BYTES = 64 * 1024;
const BARE_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;
const unsafeKey = /^(?:__proto__|prototype|constructor)$/;
const AUTHORITY_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "authentication-info",
  "proxy-authentication-info",
  "proxy-authenticate",
  "cookie",
  "cookie2",
  "set-cookie",
  "set-cookie2",
  "host",
  "forwarded",
  "x-forwarded-host",
]);

const invalidPlacement = (): never => {
  throw new Error("The reviewed credential placement is unavailable");
};
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalidPlacement();
  return value as Record<string, unknown>;
};

export function bearerValue(value: string): string {
  if (value.length > 4096 || !BARE_TOKEN.test(value)) return invalidPlacement();
  return value;
}

/** Resolve a JSON field without traversing inherited or prototype-sensitive properties. */
export function jsonField(value: unknown, path: readonly string[]): unknown {
  for (const key of path) {
    if (unsafeKey.test(key) || !Object.hasOwn(object(value), key)) return invalidPlacement();
    value = object(value)[key];
  }
  return value;
}

/** Validate the caller's placement before allowing the host to load credential material. */
function checkedHeaders(init: RequestInit | undefined): Headers {
  const headers = new Headers(init?.headers);
  if ([...headers.keys()].some((name) => AUTHORITY_HEADERS.has(name) || /^x-forwarded-/.test(name)))
    return invalidPlacement();
  return headers;
}

/** Only the host can attach a checked Authorization value. */
export function prepareAuthorization(init: RequestInit | undefined, scheme: "Bearer" | "Basic") {
  const headers = checkedHeaders(init);
  return (value: string): RequestInit => {
    headers.set("authorization", `${scheme} ${bearerValue(value)}`);
    return { ...init, headers };
  };
}

/** Validate the caller's placement before allowing the host to load credential material. */
export function prepareCredentialPlacement(placement: Placement, init: RequestInit | undefined) {
  if (placement.kind === "bearer") return prepareAuthorization(init, "Bearer");
  const headers = checkedHeaders(init);
  if (placement.kind === "named-header") {
    const name = placement.name;
    if (
      !/^[a-z][a-z0-9-]{0,63}$/.test(name) ||
      headers.has(name) ||
      AUTHORITY_HEADERS.has(name) ||
      /^(?:proxy-|x-forwarded-|content-|connection$|transfer-encoding$|upgrade$|te$|trailer$)/.test(
        name,
      )
    )
      return invalidPlacement();
    return (value: string): RequestInit => {
      if (value.length === 0 || value.length > 4096 || !/^[\x20-\x7e]+$/.test(value))
        return invalidPlacement();
      headers.set(name, value);
      return { ...init, headers };
    };
  }
  const type = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const source = init?.body;
  if (
    (init?.method ?? "GET") !== "POST" ||
    (type !== "application/json" && source != null) ||
    headers.has("content-length") ||
    headers.has("content-encoding")
  )
    return invalidPlacement();
  if (type !== undefined && type !== "application/json") return invalidPlacement();
  const bytes = typeof source === "string" ? Buffer.from(source) : source;
  if (bytes != null && (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_BODY_BYTES))
    return invalidPlacement();
  const body =
    bytes == null
      ? {}
      : object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  let target = body;
  const field = placement.path.at(-1);
  if (!field || placement.path.some((key) => unsafeKey.test(key))) return invalidPlacement();
  for (const key of placement.path.slice(0, -1)) {
    if (!Object.hasOwn(target, key)) target[key] = Object.create(null);
    target = object(target[key]);
  }
  if (Object.hasOwn(target, field)) return invalidPlacement();
  return (value: string): RequestInit => {
    if (value.length === 0 || value.length > 4096) return invalidPlacement();
    target[field] = value;
    const result = JSON.stringify(body);
    if (Buffer.byteLength(result) > MAX_BODY_BYTES) return invalidPlacement();
    headers.set("content-type", "application/json");
    return { ...init, headers, body: result };
  };
}

/** Replace a reviewed JSON slot that already contains the exact expected value. */
export function replaceJsonSlot(body: unknown, path: readonly string[], expected: string) {
  let parent = body;
  for (const key of path.slice(0, -1)) parent = ownJsonSlot(parent, key)[key];
  const key = path.at(-1);
  if (key === undefined) return invalidPlacement();
  const slot = ownJsonSlot(parent, key);
  if (slot[key] !== expected) return invalidPlacement();
  return (value: string) => {
    slot[key] = value;
  };
}

function ownJsonSlot(value: unknown, key: string): Record<string, unknown> {
  if (unsafeKey.test(key) || (Array.isArray(value) && !/^(?:0|[1-9]\d*)$/.test(key)))
    return invalidPlacement();
  const record = Array.isArray(value)
    ? (value as unknown as Record<string, unknown>)
    : object(value);
  if (!Object.hasOwn(record, key)) return invalidPlacement();
  return record;
}

const redaction = "[REDACTED]";
const replacement = Buffer.from(redaction);

function credentialForms(values: readonly string[]): Buffer[] {
  return [
    ...new Set(
      values.filter(Boolean).flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]),
    ),
  ]
    .map((value) => Buffer.from(value))
    .sort((a, b) => b.length - a.length);
}

/** The length of the longest end of `buffer` that is a proper prefix of one of `patterns`. */
function partialTail(buffer: Buffer, patterns: readonly Buffer[]): number {
  let longest = 0;
  for (const pattern of patterns) {
    const first = pattern[0];
    if (first === undefined) continue;
    const max = Math.min(pattern.length - 1, buffer.length);
    for (let k = max; k > longest; k--) {
      const at = buffer.length - k;
      if (buffer[at] === first && buffer.subarray(at).equals(pattern.subarray(0, k))) {
        longest = k;
        break;
      }
    }
  }
  return longest;
}

/** Replace exact reflected values even when they span response chunks. */
export function sanitizePlacedCredential(
  response: Response,
  values: readonly string[],
  signal: AbortSignal,
  rewritten: () => void,
): Response {
  const patterns = credentialForms(values);
  const headers = new Headers();
  for (const [name, header] of response.headers) {
    if (
      values.some((value) => value !== "" && name.includes(value.toLowerCase())) ||
      patterns.some((pattern) => Buffer.from(header).includes(pattern))
    ) {
      rewritten();
    } else if (
      !AUTHORITY_HEADERS.has(name) &&
      name !== "content-length" &&
      name !== "content-encoding"
    ) {
      headers.append(name, header);
    }
  }
  let pending = Buffer.alloc(0);
  const drain = (ctrl: TransformStreamDefaultController<Uint8Array>, end: boolean) => {
    signal.throwIfAborted();
    // Hold back only a tail that may still start a reflected value (a proper prefix of a pattern):
    // a value that spans chunks starts there, and everything before it is final. A streamed
    // response (server-sent events awaiting an answer) is never stalled behind unrelated bytes.
    const safe = end ? pending.length : pending.length - partialTail(pending, patterns);
    let offset = 0;
    while (offset < safe) {
      let position = safe;
      let match: Buffer | undefined;
      for (const pattern of patterns) {
        const at = pending.indexOf(pattern, offset);
        if (at >= 0 && at < position) {
          position = at;
          match = pattern;
        }
      }
      if (position > offset) ctrl.enqueue(pending.subarray(offset, position));
      if (match) {
        ctrl.enqueue(replacement);
        rewritten();
      }
      offset = position + (match?.length ?? 0);
    }
    pending = Buffer.from(pending.subarray(offset));
  };
  const body =
    response.body?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctrl) {
          pending = Buffer.concat([pending, chunk]);
          drain(ctrl, false);
        },
        flush(ctrl) {
          drain(ctrl, true);
        },
      }),
      { signal },
    ) ?? null;
  return new Response(body, { status: response.status, headers });
}

/** Remove reflected values from JSON strings with equivalent but noncanonical escaping. */
export function redactEscapedJson(
  body: string,
  values: readonly string[],
  rewritten: () => void,
): string {
  const patterns = [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length);
  if (patterns.length === 0) return body;
  const escaped = new RegExp(
    patterns.map((value) => value.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&")).join("|"),
    "gu",
  );
  return body.replace(/"(?:[^"\\]|\\[\s\S])*"/g, (literal) => {
    if (!literal.includes("\\")) return literal;
    let value: string;
    try {
      value = JSON.parse(literal);
    } catch {
      return literal;
    }
    const cleaned = value.replace(escaped, () => {
      rewritten();
      return redaction;
    });
    return cleaned === value ? literal : JSON.stringify(cleaned);
  });
}
