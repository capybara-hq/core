import type { CredentialPlacementDeclaration } from "@capybara-hq/plugin-sdk";

type Placement = CredentialPlacementDeclaration["placement"];
const MAX_BODY_BYTES = 64 * 1024;
const BARE_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;
const unsafeKey = /^(?:__proto__|prototype|constructor)$/;
const AUTHORITY_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "proxy-authenticate",
  "cookie",
  "cookie2",
  "set-cookie",
  "set-cookie2",
  "host",
  "forwarded",
  "x-forwarded-host",
]);

const invalid = (): never => {
  throw new Error("The reviewed credential placement is unavailable");
};
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
};

export function bearerValue(value: string): string {
  if (value.length > 4096 || !BARE_TOKEN.test(value)) return invalid();
  return value;
}

/** Resolve a JSON field without traversing inherited or prototype-sensitive properties. */
export function jsonField(value: unknown, path: readonly string[]): unknown {
  for (const key of path) {
    if (unsafeKey.test(key) || !Object.hasOwn(object(value), key)) return invalid();
    value = object(value)[key];
  }
  return value;
}

/** Validate the caller's placement before allowing the host to load credential material. */
export function prepareCredentialPlacement(placement: Placement, init: RequestInit | undefined) {
  const headers = new Headers(init?.headers);
  if ([...headers.keys()].some((name) => AUTHORITY_HEADERS.has(name) || /^x-forwarded-/.test(name)))
    return invalid();
  if (placement.kind === "bearer") {
    return (value: string): RequestInit => {
      headers.set("authorization", `Bearer ${bearerValue(value)}`);
      return { ...init, headers };
    };
  }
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
      return invalid();
    return (value: string): RequestInit => {
      if (value.length === 0 || value.length > 4096 || !/^[\x20-\x7e]+$/.test(value))
        return invalid();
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
    return invalid();
  if (type !== undefined && type !== "application/json") return invalid();
  const bytes = typeof source === "string" ? Buffer.from(source) : source;
  if (bytes != null && (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_BODY_BYTES))
    return invalid();
  const body =
    bytes == null
      ? {}
      : object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  let target = body;
  const field = placement.path.at(-1);
  if (!field || placement.path.some((key) => unsafeKey.test(key))) return invalid();
  for (const key of placement.path.slice(0, -1)) {
    if (!Object.hasOwn(target, key)) target[key] = Object.create(null);
    target = object(target[key]);
  }
  if (Object.hasOwn(target, field)) return invalid();
  return (value: string): RequestInit => {
    if (value.length === 0 || value.length > 4096) return invalid();
    target[field] = value;
    const result = JSON.stringify(body);
    if (Buffer.byteLength(result) > MAX_BODY_BYTES) return invalid();
    headers.set("content-type", "application/json");
    return { ...init, headers, body: result };
  };
}

const replacement = Buffer.from("[REDACTED]");

function credentialForms(values: readonly string[]): Buffer[] {
  return [
    ...new Set(
      values.filter(Boolean).flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]),
    ),
  ]
    .map((value) => Buffer.from(value))
    .sort((a, b) => b.length - a.length);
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
    if (AUTHORITY_HEADERS.has(name) || name === "content-length" || name === "content-encoding")
      continue;
    if (
      values.some((value) => name.includes(value.toLowerCase())) ||
      patterns.some((pattern) => Buffer.from(header).includes(pattern))
    ) {
      rewritten();
    } else headers.append(name, header);
  }
  const suffix = Math.max(0, ...patterns.map((value) => value.length - 1));
  let pending = Buffer.alloc(0);
  const drain = (ctrl: TransformStreamDefaultController<Uint8Array>, end: boolean) => {
    signal.throwIfAborted();
    const safe = end ? pending.length : Math.max(0, pending.length - suffix);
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
