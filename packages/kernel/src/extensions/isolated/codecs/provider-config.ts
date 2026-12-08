import { type core, z } from "zod";
import { configFields, getPath } from "../../../config/fields.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { codecValue } from "./index.js";

const projection = z.strictObject({
  config: z.record(z.string(), z.unknown()),
  credentialPresent: z.record(z.string(), z.boolean()),
});

export const providerConfig = (value: unknown) => codecValue(projection, value);

/** Only reviewed public fields and presence flags belong in Control. */
export function projectProviderConfig(schema: core.$ZodType | undefined, config: unknown) {
  const visible: Record<string, unknown> = Object.create(null);
  const credentialPresent: Record<string, boolean> = Object.create(null);
  for (const field of schema === undefined ? [] : configFields(schema)) {
    const value = getPath(config, field.path);
    if (field.meta?.secret) {
      credentialPresent[field.path] = value !== undefined && value !== null && value !== "";
    } else if (value !== undefined) {
      const path = field.path.split(".");
      const key = path.pop();
      if (!key) continue;
      let node = visible;
      for (const segment of path) {
        node[segment] ??= Object.create(null);
        node = node[segment] as Record<string, unknown>;
      }
      node[key] = value;
    }
  }
  return { config: visible, credentialPresent };
}

export function publicProviderConfig(schema: core.$ZodType | undefined, config: unknown) {
  const projected = projectProviderConfig(schema, config);
  if (Object.values(projected.credentialPresent).some(Boolean))
    throw new IsolatedRpcError("refused");
  return projected.config;
}

export const configuredReply = (value: unknown) => codecValue(z.boolean(), value);

/** The third argument is supplied by a kernel entry point and is never forwarded to a probe. */
export type ProviderConfigured = (
  config: unknown,
  credentialPresent?: Readonly<Record<string, boolean>>,
  orgId?: string,
) => boolean | Promise<boolean>;
