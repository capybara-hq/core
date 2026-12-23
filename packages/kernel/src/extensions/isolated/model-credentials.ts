import type { CredentialPlacementDeclaration } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { getPath } from "../../config/fields.js";
import { fieldLevels, pathLevel } from "../org-levels.js";
import { projectProviderConfig } from "./codecs/provider-config.js";
import { IsolatedRpcError } from "./rpc-frame.js";

export type ModelListingScope = { scope: "platform" } | { scope: "org"; orgId: string };
export type ModelCredentialConfig = {
  config: unknown;
  source: "platform" | "copy";
} & (
  | (ModelListingScope & { operation: "model-provider.listModels" })
  | {
      scope: "org";
      orgId: string;
      operation: "model-provider.stream" | "model-provider.embed" | "model-provider.generateImage";
      model: string;
      /** Host-selected serialized request limit. Absence keeps the inline limit. */
      uploadBytes?: number;
    }
);

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

/** Match the trusted model id against the same effective config as the credential record. */
export function modelEndpoint(call: ModelCredentialConfig, field: string) {
  if (!("model" in call)) return refuse();
  const slash = call.model.indexOf("/");
  const name = call.model.slice(0, slash);
  const id = call.model.slice(slash + 1);
  if (
    slash < 1 ||
    !id ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) ||
    name === "constructor" ||
    name === "prototype"
  )
    return refuse();
  const entries: unknown = getPath(call.config, field);
  if (!Array.isArray(entries)) return refuse();
  const matches = entries.filter((item) => item?.name === name);
  const endpoint = matches[0];
  if (
    matches.length !== 1 ||
    typeof endpoint?.baseUrl !== "string" ||
    !Array.isArray(endpoint.models) ||
    endpoint.models.filter(
      (model: unknown) =>
        typeof model === "object" && model !== null && "id" in model && model.id === id,
    ).length !== 1
  )
    return refuse();
  return { name, baseUrl: endpoint.baseUrl as string };
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Credential references always require an actual map, including at redemption. */
export function selectedModelKey(config: unknown, field: string, name: string): string | undefined {
  let record = config;
  for (const part of field.split(".")) {
    if (!plainRecord(record) || !Object.hasOwn(record, part)) return refuse();
    record = record[part];
  }
  if (!plainRecord(record)) return refuse();
  if (!Object.hasOwn(record, name)) return name in record ? refuse() : undefined;
  const key = record[name];
  if (typeof key !== "string" || !key || key.length > 4096) return refuse();
  return key;
}

/** Only the host's compiled optional secret string map can be absent on a keyless call. */
export function modelKeyPresent(
  schema: z.ZodTypeAny | undefined,
  config: unknown,
  field: string,
  name: string,
): boolean {
  if (
    plainRecord(config) &&
    !(field in config) &&
    !field.includes(".") &&
    schema instanceof z.ZodObject &&
    Object.hasOwn(schema.shape, field)
  ) {
    const node = schema.shape[field];
    const map = node instanceof z.ZodOptional ? node.unwrap() : undefined;
    if (
      map instanceof z.ZodRecord &&
      map.meta()?.secret === true &&
      map.keyType instanceof z.ZodString &&
      map.valueType instanceof z.ZodString
    )
      return false;
  }
  return selectedModelKey(config, field, name) !== undefined;
}

/** Build the child view from the very same host snapshot used for reference issuance. */
export function projectModelConfig(
  schema: z.ZodTypeAny,
  call: ModelCredentialConfig,
  placements: readonly CredentialPlacementDeclaration[],
) {
  if (call.scope === "platform" && call.source !== "platform") return refuse();
  const view = projectProviderConfig(schema, call.config);
  // Public defaults are shared. Presence follows the operation and its credential scope.
  const levels = fieldLevels(schema);
  const allowed = new Set<string>();
  const selected = new Map<string, string>();
  for (const placement of placements) {
    if (
      placement.scheme !== "bearer" ||
      placement.placement.kind === "body-field" ||
      placement.operation !== call.operation ||
      pathLevel(levels, placement.field) !== (call.scope === "platform" ? "platform" : "override")
    )
      continue;
    allowed.add(placement.field);
    if (placement.destination.kind !== "model-endpoint") continue;
    const field = placement.destination.field;
    if (
      !Object.hasOwn(view.credentialPresent, placement.field) ||
      !Array.isArray(getPath(view.config, field))
    )
      return refuse();
    if (selected.has(placement.field) && selected.get(placement.field) !== field) return refuse();
    selected.set(placement.field, field);
    const { name } = modelEndpoint(call, field);
    view.credentialPresent[placement.field] = modelKeyPresent(
      schema,
      call.config,
      placement.field,
      name,
    );
  }
  for (const field of Object.keys(view.credentialPresent)) {
    if (!allowed.has(field)) delete view.credentialPresent[field];
  }
  return view;
}
