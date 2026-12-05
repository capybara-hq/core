import { z } from "zod";
import type { RouteSchemas } from "../platform/route-schemas.js";

/** `:extension` of `GET /orgs/:orgId/extensions/:extension/directory`. */
export const OrgDirectoryParams = z.object({ extension: z.string().min(1).max(64) });

/** `:name` of `GET /admin/extensions/:name/directory/orgs`. */
export const AdminDirectoryOrgsParams = z.object({ name: z.string().min(1).max(64) });

/** A page cursor of the platform's directory list: the last row's org name and id. */
export function encodeDirectoryOrgCursor(name: string, id: string): string {
  return Buffer.from(JSON.stringify([name, id]), "utf8").toString("base64url");
}

/** A cursor part Postgres can compare: a string without NUL, which no text column holds. */
const cursorPart = (v: unknown): v is string => typeof v === "string" && !v.includes("\u0000");

/** The cursor's (name, id), or null when it is not one {@link encodeDirectoryOrgCursor} made. */
export function decodeDirectoryOrgCursor(token: string): [string, string] | null {
  try {
    const v = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(v) && v.length === 2 && cursorPart(v[0]) && cursorPart(v[1])) {
      return [v[0], v[1]];
    }
  } catch {
    // not a cursor
  }
  return null;
}

/**
 * The query of the platform's directory list: `cursor` is the `next` of the previous page;
 * `attention=1` keeps the orgs whose last run failed, was partial or was removal-blocked.
 */
export const AdminDirectoryOrgsQuery = z
  .object({
    cursor: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (c) => decodeDirectoryOrgCursor(c) !== null,
        "pass the next value of the previous page",
      )
      .optional(),
    attention: z.enum(["0", "1"]).optional(),
  })
  .strict();

export const DIRECTORY_SYNC_ROUTES: readonly RouteSchemas[] = [
  {
    route: "GET /api/v1/orgs/:orgId/extensions/:extension/directory",
    params: OrgDirectoryParams,
  },
  {
    route: "GET /api/v1/admin/extensions/:name/directory/orgs",
    params: AdminDirectoryOrgsParams,
    query: AdminDirectoryOrgsQuery,
  },
];
