import { z } from "zod";
import { configFields, describeSchema } from "../../config/fields.js";
import { platformField } from "../org-levels.js";
import { codecValue } from "./codecs/index.js";
import { IsolatedRpcError } from "./rpc-frame.js";

const MAX_TIMEOUT_SECONDS = 86_400;
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** An `https:` origin and nothing else: no path, credentials, query or fragment. */
const httpsOrigin = z.url({ protocol: /^https$/ }).refine((value) => {
  const u = new URL(value);
  return (
    !u.username && !u.password && !u.search && !u.hash && u.pathname === "/" && !value.endsWith("#")
  );
});
const schema = z.strictObject({
  apiKey: z.string().min(1),
  apiUrl: httpsOrigin,
  domain: z.string().regex(HOSTNAME),
  template: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
  timeoutSeconds: z.number().int().min(60).max(MAX_TIMEOUT_SECONDS),
  domainAllowlist: z.boolean(),
});
/** Shared by schema review and readers that must work after uninstall. */
export const reviewedE2bFields = Object.keys(schema.shape).map((path) => ({
  path,
  secret: path === "apiKey",
}));
/** Where the kernel sends `device-e2b`'s key: chosen by the super admin, never by the plugin. */
const REQUIRED = new Set(["apiUrl", "domain", "template"]);

/** The two fields that choose where the kernel sends: the route's endpoint digest covers both. */
const endpoint = z.object({ apiUrl: httpsOrigin, domain: schema.shape.domain });
export type E2bEndpointConfig = { apiOrigin: string; domain: string };

/**
 * The configured E2B endpoint of a stored deployment config value, or undefined when it is not
 * an `https:` origin and a lowercase hostname. Read without the revision's schema, so stops and
 * erasure find it after `device-e2b` is uninstalled.
 */
export function e2bEndpointConfig(value: unknown): E2bEndpointConfig | undefined {
  const parsed = endpoint.safeParse(value);
  if (!parsed.success) return undefined;
  return { apiOrigin: new URL(parsed.data.apiUrl).origin, domain: parsed.data.domain };
}

export type ReviewedE2bConfig = z.infer<typeof schema> & { apiOrigin: string };

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

/**
 * Whether a revision's deployment schema is the reviewed E2B shape (spec §2): exactly the six
 * fields, all platform-only, `apiKey` the only secret, and `apiUrl`, `domain` and `template`
 * required with no schema default, so the plugin author never picks where the key goes.
 */
export function e2bConfigShapeFits(deployment: z.core.$ZodType | undefined): boolean {
  if (!deployment) return false;
  const platform = platformField(deployment as z.ZodType);
  const fields = configFields(deployment);
  if (fields.length !== reviewedE2bFields.length) return false;
  const byPath = new Map(fields.map((f) => [f.path, f]));
  return reviewedE2bFields.every(({ path: name, secret }) => {
    const field = byPath.get(name);
    if (!field || !platform(name)) return false;
    if (Boolean(field.meta?.secret) !== secret) return false;
    if (!REQUIRED.has(name)) return true;
    const shape = describeSchema(field.schema);
    return !shape.hasDefault && !shape.optional;
  });
}

/**
 * The E2B analogue of `reviewedStorageConfig`: the reviewed shape, then the value under the
 * kernel's own patterns (an `https:` origin, a lowercase hostname, a template name). Any deviation
 * refuses. Never echoes the value.
 */
export function reviewedE2bConfig(
  deployment: z.core.$ZodType | undefined,
  value: unknown,
): ReviewedE2bConfig {
  if (!e2bConfigShapeFits(deployment)) refuse();
  const config = codecValue(schema, value);
  return { ...config, apiOrigin: new URL(config.apiUrl).origin };
}

// Building precedes the first template and does not start a device. The routing fields
// and credential still have to pass exactly the runtime checks.
const buildSchema = schema.partial({ template: true, timeoutSeconds: true, domainAllowlist: true });

export function reviewedE2bBuildConfig(deployment: z.core.$ZodType | undefined, value: unknown) {
  if (!e2bConfigShapeFits(deployment)) refuse();
  const config = codecValue(buildSchema, value);
  return { ...config, apiOrigin: new URL(config.apiUrl).origin };
}
