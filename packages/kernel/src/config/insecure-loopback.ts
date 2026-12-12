/**
 * Where the plain-http loopback switches may be used: local development and tests only, refused
 * where `extensionPermissions.autoApprove` is (`auto-approve.ts`): in the official images and with
 * `NODE_ENV=production`. Wherever `net.allowInsecureLoopback` loads, it never applies to an
 * isolated extension's `ctx.net` (`ctx/net.ts`); it does let the kernel's isolated PostgreSQL
 * multiplexer use plain TCP to a loopback host (`extensions/isolated/pg-upstream-target.ts`).
 */

/** The switches and what each lets through over plain http. */
export const INSECURE_LOOPBACK_SETTINGS = {
  "net.allowInsecureLoopback":
    "it lets extensions reach loopback addresses over plain http, and the isolated PostgreSQL multiplexer reach a loopback PostgreSQL without TLS",
  "marketplaces.allowInsecureLoopback":
    "it lets the kernel fetch marketplaces, packages, git sources and icons from loopback addresses over plain http",
  "tools.oauthAllowInsecureLoopback":
    "it lets the kernel's OAuth discovery, registration and token requests reach loopback addresses over plain http",
} as const;

export type InsecureLoopbackSetting = keyof typeof INSECURE_LOOPBACK_SETTINGS;

/** Why `setting` is refused here, or undefined when it may be used. */
export function insecureLoopbackRefusal(
  where: { nodeEnv: string | undefined; officialImage: boolean },
  setting: InsecureLoopbackSetting = "net.allowInsecureLoopback",
): string | undefined {
  const purpose = `${INSECURE_LOOPBACK_SETTINGS[setting]} and is for local development and tests only`;
  if (where.officialImage) return `${setting} is refused in the official images: ${purpose}`;
  if (where.nodeEnv === "production") {
    return `${setting} is refused with NODE_ENV=production: ${purpose}`;
  }
  return undefined;
}
