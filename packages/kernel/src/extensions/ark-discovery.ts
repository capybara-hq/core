import { createHash, createHmac } from "node:crypto";
import {
  ARK_REGION_PROFILE,
  type ArkDiscovery,
  type ArkDiscoveryResult,
  type ExtensionManifest,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { getPath } from "../config/fields.js";
import { isolatedDeploymentSchema } from "./isolated/admission.js";

// Server full access shares process memory and the environment. Only isolation contains hostile
// code. Neither host path injects credentials into the environment or hands them to plugin code,
// including its config transforms and refinements.
export function arkDeploymentSchema(
  manifest: Pick<ExtensionManifest, "permissions">,
  packaged: unknown,
) {
  if (!manifest.permissions?.arkDiscovery) throw new Error("Ark discovery is not declared");
  return isolatedDeploymentSchema(packaged);
}

const operation = ARK_REGION_PROFILE.listEndpoints;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const mac = (key: string | Buffer, text: string) => createHmac("sha256", key).update(text).digest();
function sign(
  region: keyof typeof operation.origins,
  body: string,
  ak: string,
  sk: string,
  now: Date,
) {
  const date = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const day = date.slice(0, 8);
  const host = new URL(operation.origins[region]).host;
  const hash = digest(body);
  const names = "content-type;host;x-content-sha256;x-date";
  const canonical = [
    operation.method,
    operation.path,
    operation.query,
    `content-type:application/json\nhost:${host}\nx-content-sha256:${hash}\nx-date:${date}\n`,
    names,
    hash,
  ].join("\n");
  const scope = `${day}/${region}/ark/request`;
  const key = mac(mac(mac(mac(sk, day), region), "ark"), "request");
  const signature = mac(key, ["HMAC-SHA256", date, scope, digest(canonical)].join("\n")).toString(
    "hex",
  );
  return {
    "content-type": "application/json",
    "x-content-sha256": hash,
    "x-date": date,
    authorization: `HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${names}, Signature=${signature}`,
  };
}

const text = z.string().max(1024);
const result = z.object({
  TotalCount: z.number().int().nonnegative().optional(),
  Items: z
    .array(
      z.object({
        Id: text.min(1),
        Name: text.default(""),
        Status: text.default(""),
        ModelReference: z
          .object({
            FoundationModel: z.object({ Name: text, ModelVersion: text.default("") }).nullish(),
          })
          .nullish(),
      }),
    )
    .max(100),
});
const failed = (
  reason: Extract<ArkDiscoveryResult, { ok: false }>["reason"],
): ArkDiscoveryResult => ({ ok: false, reason });
async function readBoundedJson(
  response: Response,
): Promise<{ ok: true; raw: unknown } | { ok: false; result: ArkDiscoveryResult }> {
  const reader = response.body?.getReader();
  if (!reader) {
    return {
      ok: false,
      result: failed(response.ok ? "management_invalid_response" : "management_vendor_error"),
    };
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) {
        await reader.cancel();
        return { ok: false, result: failed("management_invalid_response") };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return { ok: true, raw: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return {
      ok: false,
      result: failed(response.ok ? "management_invalid_response" : "management_vendor_error"),
    };
  }
}

function classifyVendorError(code: unknown): ArkDiscoveryResult | undefined {
  if (typeof code !== "string") return undefined;
  if (
    /^(invalidaccesskey|signaturedoesnotmatch|invalidcredential|invalidauthorization)/i.test(code)
  )
    return failed("management_credentials_invalid");
  if (/access[_-]?denied|permission|forbidden|unauthorizedoperation/i.test(code))
    return failed("management_access_denied");
  return undefined;
}

async function parse(response: Response, privateValues: string[]): Promise<ArkDiscoveryResult> {
  // These statuses are conclusive even for an empty, malformed or oversized vendor body.
  if (response.status === 401 || response.status === 403 || response.status === 429) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401) return failed("management_credentials_invalid");
    return failed(response.status === 403 ? "management_access_denied" : "management_vendor_error");
  }
  const body = await readBoundedJson(response);
  if (!body.ok) return body.result;
  const error = getPath(body.raw, "ResponseMetadata.Error");
  const classified = classifyVendorError(getPath(error, "Code"));
  if (classified) return classified;
  if (!response.ok || error != null) return failed("management_vendor_error");
  const parsed = result.safeParse(getPath(body.raw, "Result"));
  if (!parsed.success) return failed("management_invalid_response");
  const { TotalCount, Items } = parsed.data;
  const projected = {
    ...(TotalCount !== undefined && { TotalCount }),
    Items: Items.map(({ Id, Name, Status, ModelReference }) => {
      const FoundationModel = ModelReference?.FoundationModel;
      return { Id, Name, Status, ...(FoundationModel && { ModelReference: { FoundationModel } }) };
    }),
  };
  const json = JSON.stringify(projected);
  // Leave room for the RPC envelope. Match escaped strings too, including quotes in a secret.
  if (
    privateValues.some((v) => json.includes(JSON.stringify(v).slice(1, -1))) ||
    Buffer.byteLength(json) > 240 * 1024
  )
    return failed("management_invalid_response");
  return { ok: true, Result: projected };
}

interface Host {
  signal: AbortSignal;
  grant(): Promise<boolean>;
  send(url: string, init: RequestInit): Promise<Response>;
  now?(): Date;
}
export function arkDiscovery(config: unknown, host: Host): ArkDiscovery {
  const ak = getPath(config, "management.accessKeyId");
  const sk = getPath(config, "management.secretAccessKey");
  const region = getPath(config, "region") ?? ARK_REGION_PROFILE.defaultRegion;
  const present = typeof ak === "string" && !!ak && typeof sk === "string" && !!sk;
  return {
    present,
    async listEndpoints(input) {
      if (!present) return failed("management_unavailable");
      if (region !== "cn-beijing" && region !== "cn-shanghai") return failed("management_refused");
      try {
        const parsed = operation.body.safeParse(input);
        if (!parsed.success || host.signal.aborted || !(await host.grant()) || host.signal.aborted)
          return failed("management_refused");
        const body = JSON.stringify(parsed.data);
        const headers = sign(region, body, ak, sk, host.now?.() ?? new Date());
        // abort-any(rare): one short-lived deadline per discovery page.
        const signal = AbortSignal.any([host.signal, AbortSignal.timeout(30000)]);
        const url = `${operation.origins[region]}${operation.path}?${operation.query}`;
        try {
          const response = await host.send(url, {
            method: operation.method,
            headers,
            body,
            redirect: "error",
            signal,
          });
          const reply = await parse(response, [
            ak,
            sk,
            headers.authorization,
            headers.authorization.slice(-64),
          ]);
          return signal.aborted || !(await host.grant()) ? failed("management_refused") : reply;
        } catch {
          return failed(host.signal.aborted ? "management_refused" : "management_transport");
        }
      } catch {
        return failed("management_refused");
      }
    },
  };
}
