import { z } from "zod";
import type { RouteSchemas } from "../platform/route-schemas.js";

export const CloudCredentialParams = z.object({ versionId: z.string().uuid() }).strict();
export const CloudCredentialRetireBody = z
  .object({
    /** The E2B endpoint whose digest the route retains, to prove the key dead (an E2B 401). */
    endpoint: z
      .object({
        apiOrigin: z.string().url().startsWith("https://").max(2048),
        domain: z.string().min(1).max(253),
      })
      .strict()
      .optional(),
  })
  .strict();

/** The version list's route (E2B transport spec §3.4); retire is a human-only exclusion. */
export const CLOUD_CREDENTIAL_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/admin/devices/cloud-credentials" },
];
