import { existsSync } from "node:fs";

/**
 * Where `extensionPermissions.autoApprove` may be used (extension permission model spec, "Review,
 * updates and provenance"; plan task 1.3c): outside production only. It is refused in the official
 * images, identified by the build-time marker file the kernel image writes (`docker/kernel.Dockerfile`),
 * and with `NODE_ENV=production`. The marker is a root-owned file at a fixed path, so changing the
 * environment cannot remove an official image's restriction.
 */

/** The build marker of the official kernel image. */
export const OFFICIAL_IMAGE_MARKER = "/app/.capybara-official-image";

/** Whether this process runs in an official kernel image (the build marker exists). */
export function isOfficialImage(marker: string = OFFICIAL_IMAGE_MARKER): boolean {
  return existsSync(marker);
}

/** Why `autoApprove` is refused here, or undefined when it may be used. */
export function autoApproveRefusal(where: {
  nodeEnv: string | undefined;
  officialImage: boolean;
}): string | undefined {
  if (where.officialImage) {
    return "extensionPermissions.autoApprove is refused in the official images; approve extensions with `capybara bootstrap approve` and in the admin console";
  }
  if (where.nodeEnv === "production") {
    return "extensionPermissions.autoApprove is refused with NODE_ENV=production; approve extensions with `capybara bootstrap approve` and in the admin console";
  }
  return undefined;
}
