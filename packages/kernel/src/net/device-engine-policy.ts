import { isIP } from "node:net";
import { z } from "zod";
import type { KernelConfig } from "../config/schema.js";
import {
  isLinkLocalAddress,
  isLoopbackOrUnspecifiedAddress,
  normalizeHost,
} from "./public-address.js";

// The intersection of device-docker rc.41 and the sandbox proxy. A selector is a
// complete operation, never a user-supplied regex or prefix.
export const ENGINE_OPERATIONS = [
  "GET /version",
  "POST /containers/create",
  "GET /containers/{container}/json",
  "POST /containers/{container}/start",
  "POST /containers/{container}/stop",
  "POST /containers/{container}/restart",
  "POST /containers/{container}/unpause",
  "POST /containers/{container}/exec",
  "DELETE /containers/{container}",
  "GET /exec/{id}/json",
  "POST /exec/{id}/start",
  "POST /volumes/create",
  "GET /volumes/{volume}",
  "DELETE /volumes/{volume}",
  "POST /networks/create",
  "GET /networks/{network}",
  "DELETE /networks/{network}",
  "GET /images/{image}/json",
  "POST /images/create",
] as const;
export type EngineOperation = (typeof ENGINE_OPERATIONS)[number];

export function engineEndpointValid(value: string): boolean {
  if (/^unix:\/\/\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(value)) {
    return !value.split("/").some((part) => part === "." || part === "..");
  }
  if (!/^tcp:\/\/(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\]):[1-9]\d{0,4}$/.test(value)) return false;
  try {
    const url = new URL(value.replace(/^tcp:/, "http:"));
    const host = normalizeHost(url.hostname);
    return (
      Boolean(host) &&
      host !== "localhost" &&
      (!isIP(host) || (!isLinkLocalAddress(host) && !isLoopbackOrUnspecifiedAddress(host)))
    );
  } catch {
    return false;
  }
}

export function collidesWithIsolation(endpoint: string, engineUrl: string | undefined) {
  if (!engineUrl || !endpoint.startsWith("tcp:")) return false;
  const a = new URL(endpoint.replace(/^tcp:/, "http:"));
  const b = new URL(engineUrl);
  return normalizeHost(a.hostname) === normalizeHost(b.hostname) && a.port === b.port;
}

export type DeviceEngine = KernelConfig["net"]["deviceEngines"][string];
const resource = /^cap-[A-Za-z0-9_.-]+$/;
const network = /^cap[A-Za-z0-9_.-]*$/;
const image = /^[A-Za-z0-9][A-Za-z0-9_.:@-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.:@-]*)*$/;
const exec = /^[a-f0-9]{64}$/;
const numbers = z.number().int().positive();
const strings = z.array(z.string());
const labels = z.record(z.string(), z.string());
const volume = z.string().regex(resource);
const schemas: Partial<Record<EngineOperation, z.ZodType>> = {
  "POST /exec/{id}/start": z.strictObject({ Detach: z.literal(false), Tty: z.literal(false) }),
  "POST /containers/{container}/exec": z.strictObject({
    AttachStdin: z.boolean(),
    AttachStdout: z.literal(true),
    AttachStderr: z.literal(true),
    Tty: z.literal(false),
    Cmd: strings.min(1),
    Env: strings.optional(),
    User: z.string().optional(),
    WorkingDir: z.string().optional(),
  }),
  "POST /volumes/create": z.strictObject({
    Name: volume,
    Labels: labels,
    Driver: z
      .string()
      .regex(/^[a-zA-Z0-9_.-]+$/)
      .optional(),
    DriverOpts: z.strictObject({ size: z.string().regex(/^[1-9]\d*M$/) }).optional(),
  }),
  "POST /networks/create": z.union([
    z.strictObject({
      Name: z.string().regex(network),
      Driver: z.literal("bridge"),
      Labels: labels,
      Options: z.strictObject({ "com.docker.network.bridge.enable_icc": z.literal("false") }),
    }),
    z.strictObject({
      Name: z.string().regex(network),
      Driver: z.literal("bridge"),
      Labels: labels,
      Internal: z.literal(true),
      EnableIPv6: z.literal(false),
      Options: z.strictObject({ "com.docker.network.bridge.inhibit_ipv4": z.literal("true") }),
    }),
  ]),
  "POST /containers/create": z.strictObject({
    Image: z.string().regex(image),
    User: z.string().optional(),
    WorkingDir: z.literal("/workspace").optional(),
    Cmd: z.tuple([z.literal("sleep"), z.literal("infinity")]).optional(),
    Env: strings,
    Labels: labels,
    HostConfig: z
      .strictObject({
        Runtime: z.enum(["runsc", "runc"]).optional(),
        Init: z.literal(true),
        ReadonlyRootfs: z.literal(true),
        CapDrop: z.tuple([z.literal("ALL")]),
        SecurityOpt: z.tuple([z.literal("no-new-privileges:true")]),
        Memory: numbers,
        MemorySwap: numbers,
        NanoCpus: numbers,
        PidsLimit: numbers,
        IpcMode: z.literal("private").optional(),
        ShmSize: numbers.optional(),
        NetworkMode: z.union([z.literal("none"), z.string().regex(network)]),
        Tmpfs: z
          .record(
            z.string().startsWith("/"),
            z
              .string()
              .regex(/^rw,(?:noexec,)?nosuid,nodev,size=\d+[km],(?:uid=\d+,gid=\d+,)?mode=\d{4}$/),
          )
          .optional(),
        Mounts: z
          .array(
            z.strictObject({
              Type: z.literal("volume"),
              Source: volume,
              Target: z.string().startsWith("/"),
              ReadOnly: z.literal(true).optional(),
            }),
          )
          .optional(),
      })
      .refine((h) => h.Memory === h.MemorySwap),
    NetworkingConfig: z
      .strictObject({ EndpointsConfig: z.record(z.string().regex(network), z.strictObject({})) })
      .optional(),
  }),
};

const selectors = ENGINE_OPERATIONS.map((op) => {
  const pattern = op
    .replace("{container}", resource.source.slice(1, -1))
    .replace("{volume}", resource.source.slice(1, -1))
    .replace("{network}", network.source.slice(1, -1))
    .replace("{id}", exec.source.slice(1, -1))
    .replace("{image}", image.source.slice(1, -1));
  return { op, re: new RegExp(`^${pattern}$`) };
});

function validQuery(op: EngineOperation, query: string) {
  switch (op) {
    case "POST /containers/create":
      return /^\?name=cap-[A-Za-z0-9_.-]+$/.test(query);
    case "POST /containers/{container}/stop":
      return query === "?t=5";
    case "POST /containers/{container}/restart":
      return query === "?t=0";
    case "DELETE /containers/{container}":
      return query === "?force=true";
    case "POST /images/create": {
      const ref = new URLSearchParams(query).get("fromImage");
      return (
        ref !== null &&
        image.test(ref) &&
        query === `?${new URLSearchParams({ fromImage: ref }).toString()}`
      );
    }
    default:
      return query === "";
  }
}

export function checkEngineRequest(
  engine: DeviceEngine,
  path: string,
  method: string,
  body: string | undefined,
  upgrade: boolean,
) {
  if (
    typeof path !== "string" ||
    path.length > 2048 ||
    !path.startsWith(`${engine.apiPrefix}/`) ||
    typeof method !== "string" ||
    !["GET", "POST", "DELETE"].includes(method)
  )
    return;
  const offset = path.indexOf("?");
  const route = path.slice(engine.apiPrefix.length, offset < 0 ? undefined : offset);
  const query = offset < 0 ? "" : path.slice(offset);
  const op = selectors.find((s) => s.re.test(`${method} ${route}`))?.op;
  if (
    !op ||
    upgrade !== (op === "POST /exec/{id}/start") ||
    !validQuery(op, query) ||
    (engine.allowedPaths && !engine.allowedPaths.includes(op))
  )
    return;
  const schema = schemas[op];
  if (!schema) return body === undefined ? op : undefined;
  if (typeof body !== "string" || Buffer.byteLength(body) > 32768) return;
  try {
    const parsed = JSON.parse(body);
    // Require the provider's canonical serialization. Duplicate keys, escaped keys and
    // alternate encodings must never reach a second parser with different semantics.
    if (JSON.stringify(parsed) !== body || !schema.safeParse(parsed).success) return;
    if (op !== "POST /containers/{container}/exec" && (/\\u/.test(body) || /[^ -~]/.test(body)))
      return;
    return op;
  } catch {
    return;
  }
}
