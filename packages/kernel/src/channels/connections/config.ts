import { isIP } from "node:net";
import {
  CHANNEL_EXTENSION_POINT,
  type Channel,
  missingInboundModeFields,
} from "@capybara-hq/plugin-sdk";
import type { z } from "zod";
import { configFields, getPath, secretValues } from "../../config/fields.js";
import { queryEnabledPlugins } from "../../ctx/create-ctx.js";
import { createSecrets } from "../../ctx/secrets.js";
import { ApiError } from "../../errors.js";
import { toIssues } from "../../extensions/config-issues.js";
import {
  configMessages,
  describeConfigUiProblems,
  type JsonSchema,
  safeConfigFormSchema,
} from "../../extensions/config-json-schema.js";
import type { ExtensionPointEntry } from "../../extensions/registry.js";
import { isForbiddenAddress, isLoopbackHost, normalizeHost } from "../../net/public-address.js";
import { webhookBase } from "../webhook-url.js";
import {
  type ChannelConnectionsHost,
  type ChannelInboundInfo,
  connectionSecretKey,
  type InboundMode,
  type Obj,
  PLUGIN_CALL_TIMEOUT_MS,
  SECRETS_NAMESPACE,
} from "./types.js";

/**
 * A public https address: https, and the host is not loopback, a private / link-local / reserved
 * IP, `localhost`, `*.localhost`, `*.local`, `*.internal` or a single label (no DNS lookup).
 */
export function isPublicHttpsUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  const host = normalizeHost(u.hostname);
  if (isLoopbackHost(host)) return false;
  if (isIP(host) !== 0) return !isForbiddenAddress(host);
  if (!host.includes(".")) return false;
  return ![".localhost", ".local", ".internal"].some((s) => host.endsWith(s));
}

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function setDeep(obj: Obj, path: string, value: unknown): void {
  const segs = path.split(".");
  let node: Obj = obj;
  for (const seg of segs.slice(0, -1)) {
    if (node[seg] === undefined) node[seg] = {};
    else if (!isObj(node[seg])) return;
    node = node[seg] as Obj;
  }
  node[segs[segs.length - 1] as string] = value;
}

export function deleteDeep(obj: Obj, path: string): void {
  const segs = path.split(".");
  let node: unknown = obj;
  for (const seg of segs.slice(0, -1)) {
    if (!isObj(node)) return;
    node = node[seg];
  }
  if (isObj(node)) delete node[segs[segs.length - 1] as string];
}

export const secretPaths = (schema: z.ZodTypeAny): string[] =>
  configFields(schema)
    .filter((f) => f.meta?.secret)
    .map((f) => f.path);

/** Splits a validated full config into its non-secret fields and a `{ path: value }` secret map. */
export function splitConfig(schema: z.ZodTypeAny, full: Obj): { plain: Obj; secrets: Obj } {
  const plain = structuredClone(full);
  const secrets: Obj = {};
  for (const p of secretPaths(schema)) {
    const v = getPath(full, p);
    if (v !== undefined) secrets[p] = v;
    deleteDeep(plain, p);
  }
  return { plain, secrets };
}

export function channelEntry(host: ChannelConnectionsHost, plugin: string): ExtensionPointEntry {
  const e = host.registry
    .list("channel")
    .find((x) => x.plugin === plugin && x.capability === CHANNEL_EXTENSION_POINT);
  if (!e) {
    throw new ApiError("extension.not_found", `Extension ${plugin} does not provide a channel`);
  }
  return e;
}

/** The extension's `channel@1`; not loaded or not provided -> `extension.not_found`. */
export function channelOf(host: ChannelConnectionsHost, plugin: string): Channel {
  return channelEntry(host, plugin).impl as Channel;
}

/** The loaded version of a channel extension, for warnings ("unknown" when not provided). */
export function versionOf(host: ChannelConnectionsHost, plugin: string): string {
  return (
    host.registry
      .list("channel")
      .find((x) => x.plugin === plugin && x.capability === CHANNEL_EXTENSION_POINT)?.version ??
    "unknown"
  );
}

/**
 * The connection schema's form JSON Schema; invalid hints are stripped and warned about once per
 * `<plugin>@<version>` on this replica (spec §4.1: the connection level is checked at its first
 * conversion, not at load). Never throws: a hint conversion that throws serves the plain schema,
 * else null, with one warning per schema.
 */
export function formSchema(
  host: ChannelConnectionsHost,
  plugin: string,
  version: string,
  schema: z.ZodTypeAny,
) {
  const r = safeConfigFormSchema(schema, "connection", (err, fallback) =>
    host.log.warn(
      "the channel connection form schema could not be built with its UI hints; hints dropped",
      { plugin, version, schema: fallback, err },
    ),
  );
  const key = `${plugin}@${version}`;
  if (r && r.problems.length > 0 && !host.hintsWarned.has(key)) {
    host.hintsWarned.add(key);
    host.log.warn("extension config UI hints are invalid and ignored", {
      plugin,
      version,
      detail: describeConfigUiProblems("connection", r.problems),
    });
  }
  return r;
}

/**
 * The connection schema's form JSON Schema (secret fields carry `x-secret`, no values), a copy.
 * Never throws: when even the plain conversion fails, an empty object schema (a save is still
 * validated here).
 */
export function jsonSchemaOf(host: ChannelConnectionsHost, plugin: string): JsonSchema {
  const entry = channelEntry(host, plugin);
  const r = formSchema(host, plugin, entry.version, (entry.impl as Channel).connectionSchema);
  return r ? structuredClone(r.schema) : { type: "object" };
}

export function parseConfig(
  host: ChannelConnectionsHost,
  plugin: string,
  schema: z.ZodTypeAny,
  config: unknown,
): Obj {
  const r = schema.safeParse(config);
  if (!r.success) {
    throw new ApiError(
      "extension.config_invalid",
      `Invalid channel connection config for extension ${plugin}`,
      toIssues(
        r.error,
        configMessages(formSchema(host, plugin, versionOf(host, plugin), schema)?.schema),
      ),
    );
  }
  return r.data as Obj;
}

export async function verifyCredentials(
  channel: Channel,
  config: unknown,
): Promise<{ botUserId: string; tenantId: string }> {
  try {
    const r = await channel.verify({
      config,
      signal: AbortSignal.timeout(PLUGIN_CALL_TIMEOUT_MS),
    });
    return { botUserId: r.botUserId, tenantId: r.tenantId };
  } catch {
    // Extension errors may include credentials; never echo them back.
    throw new ApiError("channel.verify_failed", "The channel rejected the connection credentials");
  }
}

export function reportSecrets(
  host: ChannelConnectionsHost,
  schema: z.ZodTypeAny,
  config: unknown,
): void {
  const values = secretValues(schema, config);
  if (values.length > 0) host.log.addOrgSecrets(values);
}

export async function readSecrets(
  host: ChannelConnectionsHost,
  orgId: string,
  id: string,
): Promise<Obj> {
  const raw = await createSecrets(host.db, host.keyring, SECRETS_NAMESPACE).get(
    orgId,
    connectionSecretKey(id),
  );
  return raw === null ? {} : (JSON.parse(raw) as Obj);
}

/** The extension is not enabled in this organization -> `extension.not_enabled`. */
export async function assertEnabled(
  host: ChannelConnectionsHost,
  orgId: string,
  plugin: string,
): Promise<void> {
  if (!(await queryEnabledPlugins(host.db, orgId)).has(plugin)) {
    throw new ApiError(
      "extension.not_enabled",
      `Extension ${plugin} is not enabled for this organization`,
    );
  }
}

/** Refuse a new channel effect while the platform has paused this provider. */
export async function assertProviderAvailable(
  host: ChannelConnectionsHost,
  plugin: string,
): Promise<void> {
  if (!(await host.availability.platformAllows("channel", plugin))) {
    throw new ApiError(
      "channel.provider_paused",
      `The platform has paused channels from ${plugin}; ask a super admin to resume the provider`,
    );
  }
}

export function webhookBaseOf(host: ChannelConnectionsHost): string | undefined {
  return webhookBase(host.config.get());
}

/**
 * Switching to webhook mode needs a plugin that implements `Channel.webhook` and a configured
 * `channels.webhookBaseUrl` (otherwise there is no URL to give the platform): 409 otherwise.
 */
export function assertWebhookAvailable(host: ChannelConnectionsHost, plugin: string): void {
  if (host.channel(plugin).webhook === undefined) {
    throw new ApiError(
      "channel.webhook_unavailable",
      `Extension ${plugin} does not support webhook inbound`,
    );
  }
  if (webhookBaseOf(host) === undefined) {
    throw new ApiError(
      "channel.webhook_unavailable",
      "Webhook inbound needs channels.webhookBaseUrl to be configured",
    );
  }
}

/**
 * The fields the inbound mode requires (`x-ui.inboundModes`, channel inbound mode fields spec §3)
 * must have a value in `full` (the parsed config, stored secrets included): 400
 * `extension.config_invalid` with one issue per missing field otherwise. A plugin without the hint
 * passes.
 */
export function assertModeFields(
  host: ChannelConnectionsHost,
  plugin: string,
  schema: z.ZodTypeAny,
  mode: InboundMode,
  full: Obj,
): void {
  const js = formSchema(host, plugin, versionOf(host, plugin), schema)?.schema;
  if (js === undefined) return;
  const missing = missingInboundModeFields(js, mode, (field) => {
    const v = getPath(full, field);
    return v !== undefined && v !== null && v !== "";
  });
  if (missing.length === 0) return;
  throw new ApiError(
    "extension.config_invalid",
    `Invalid channel connection config for extension ${plugin}`,
    missing.map((field) => ({
      path: field,
      segments: [field],
      message: `required in ${mode} mode`,
    })),
  );
}

/** Whether the plugin's connections can use webhook inbound (spec §4); `extension.not_found`. */
export function inboundInfoOf(host: ChannelConnectionsHost, plugin: string): ChannelInboundInfo {
  const webhookSupported = host.channel(plugin).webhook !== undefined;
  const base = webhookBaseOf(host);
  return {
    webhookSupported,
    webhookAvailable: webhookSupported && base !== undefined,
    webhookPublic: webhookSupported && base !== undefined && isPublicHttpsUrl(base),
  };
}

/**
 * The secret fields (dot paths) the inbound mode requires of the plugin's connection form
 * (`x-ui.inboundModes`), for the Platform tool's person fields.
 */
export function modeRequiredFieldsOf(
  host: ChannelConnectionsHost,
  plugin: string,
  mode: InboundMode,
): string[] {
  return missingInboundModeFields(host.jsonSchema(plugin), mode, () => false);
}
