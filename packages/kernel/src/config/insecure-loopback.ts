/**
 * Where `net.allowInsecureLoopback` may be used: local development and tests only, refused where
 * `extensionPermissions.autoApprove` is (`auto-approve.ts`): in the official images and with
 * `NODE_ENV=production`. Wherever it loads, it never applies to an isolated extension's `ctx.net`
 * (`ctx/net.ts`).
 */

/** Why `net.allowInsecureLoopback` is refused here, or undefined when it may be used. */
export function insecureLoopbackRefusal(where: {
  nodeEnv: string | undefined;
  officialImage: boolean;
}): string | undefined {
  const purpose =
    "it lets extensions reach loopback addresses over plain http and is for local development and tests only";
  if (where.officialImage) {
    return `net.allowInsecureLoopback is refused in the official images: ${purpose}`;
  }
  if (where.nodeEnv === "production") {
    return `net.allowInsecureLoopback is refused with NODE_ENV=production: ${purpose}`;
  }
  return undefined;
}
