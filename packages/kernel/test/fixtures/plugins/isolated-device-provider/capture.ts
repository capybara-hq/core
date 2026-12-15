import docker from "./expected/docker.json" with { type: "json" };
import e2b from "./expected/e2b.json" with { type: "json" };
import local from "./expected/local.json" with { type: "json" };

// The 5.1b design and T03 owner baseline (baseline and checkDeclaredCall) require
// empty write roots on create, resume and service startup or probe, including host services.
// The SDK service digest covers the same main.js bytes (6f 6b 0a) for both launches
// and the probe. The host launch references the cached files by digest.
const profiles = { docker, e2b, local };
type Secrets = Readonly<Record<string, string>>;

// Only resolve markers in the independent scripts, never in received data.
function resolve(value: unknown, secrets: Secrets): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => resolve(v, secrets));
  if ("$secret" in value && typeof value.$secret === "string") {
    const secret = secrets[value.$secret];
    if (!secret || ("bytes" in value && Buffer.byteLength(secret) !== value.bytes))
      throw new Error("Missing or invalid test secret");
    return "prefix" in value && typeof value.prefix === "string" ? value.prefix + secret : secret;
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, secrets)]));
}

// Compare decoded data before any stringify/clone could discard a key or invoke a getter.
function matches(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== "object") return Object.is(actual, expected);
  if (
    actual === null ||
    typeof actual !== "object" ||
    Array.isArray(actual) !== Array.isArray(expected) ||
    Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)
  )
    return false;
  const keys = Reflect.ownKeys(expected);
  if (keys.length !== Reflect.ownKeys(actual).length) return false;
  return keys.every((key) => {
    const field = Object.getOwnPropertyDescriptor(actual, key);
    return (
      field !== undefined &&
      "value" in field &&
      field.enumerable === Object.prototype.propertyIsEnumerable.call(expected, key) &&
      matches(field.value, Reflect.get(expected, key))
    );
  });
}

/** A receiving endpoint. Each call, including a rejected attempt, leaves a secret-free record. */
export function capture<P extends keyof typeof profiles>(
  profile: P,
  steps: readonly (keyof (typeof profiles)[P] & string)[],
  secrets: Secrets = {},
) {
  const fixtures: Record<string, { request: unknown; response: unknown }> = profiles[profile];
  const script = steps.map((step) => {
    const fixture = fixtures[step];
    if (!fixture || !Object.hasOwn(fixtures, step)) throw new Error("Unknown fixture");
    const { request, response } = fixture;
    return {
      step,
      request,
      expected: resolve(request, secrets),
      response: resolve(response, secrets),
    };
  });
  let next = 0;
  const requests: unknown[] = [];
  return {
    get requests() {
      return structuredClone(requests);
    },
    receiveJson(wire: string): unknown {
      let actual: unknown;
      try {
        actual = JSON.parse(wire);
      } catch {
        // Parser messages can include a fragment of the actual payload.
        requests.push({ rejected: true });
        throw new Error("Malformed request");
      }
      return this.receive(actual);
    },
    receive(actual: unknown): unknown {
      const entry = script[next];
      if (!entry || !matches(actual, entry.expected)) {
        requests.push({ rejected: true });
        throw new Error(
          entry ? `Request mismatch at ${profile}.${entry.step}` : "Unexpected request",
        );
      }
      // The strict match proves equality. Retain only the version with secret markers.
      requests.push(entry.request);
      next++;
      return structuredClone(entry.response);
    },
    done() {
      if (requests.length !== next) throw new Error("Rejected request");
      if (next !== script.length) throw new Error("Missing request");
    },
  };
}
