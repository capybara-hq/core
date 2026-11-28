import { createHash } from "node:crypto";
import {
  DeviceAccessError,
  isLoopbackGrantHost,
  SITE_ACCESS_ACTIONS,
  type SiteAccessAction,
  type SiteAccessAsk,
} from "@capybara-hq/plugin-sdk";

/** The request reported from a particular device service, bound to the call that sent it. */
import type { KernelSchemaDb } from "../db/kernel-schema.js";

export interface ReportedSiteAccess extends SiteAccessAsk {
  extension: string;
  serviceId: string;
  deviceId: string;
}

export function isSiteAccessOrigin(origin: unknown): origin is string {
  if (typeof origin !== "string" || origin.length > 300) return false;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      parsed.origin === origin &&
      !isLoopbackGrantHost(parsed.hostname.replace(/^\[(.*)\]$/, "$1"))
    );
  } catch {
    return false;
  }
}

/** Refuse malformed requests before retaining any detail in the call or the approval. */
export function assertSiteAccessAction(action: SiteAccessAction, origin: string): void {
  if (!SITE_ACCESS_ACTIONS.includes(action) || !isSiteAccessOrigin(origin)) {
    throw new DeviceAccessError(
      "invalid_request",
      "Use a canonical HTTP(S) site origin and action.",
    );
  }
}

export const siteAccessDetailHash = (detail: string): string =>
  createHash("sha256").update(detail, "utf8").digest("hex");

/** Installed code can still be loaded after a deployment update. Bind to the desired package. */
export async function siteAccessInstallActive(
  db: KernelSchemaDb,
  extension: string,
  sha256: string | null,
  lock = false,
): Promise<boolean> {
  let q = db
    .selectFrom("extension_installs")
    .select(["sha256", "desired_state"])
    .where("name", "=", extension);
  if (lock) q = q.forShare();
  const row = await q.executeTakeFirst();
  return row === undefined
    ? sha256 === null
    : row.desired_state === "enabled" && row.sha256 === sha256;
}
