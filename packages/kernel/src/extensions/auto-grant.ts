import { autoApproveRefusal, isOfficialImage } from "../config/auto-approve.js";

/**
 * Why an automatic (`auto`) revision grant may not be written or honored here, or undefined when
 * it may: refused in an official image (its build marker) and with NODE_ENV=production, whatever
 * the configuration says (extension permission model plan task 1.5a). The grant store and
 * `RevisionReviews.autoGrant` both ask this one function.
 */
export function autoGrantRefusal(): string | undefined {
  // the image marker is a file that never changes while the process runs: checked once
  officialImage ??= isOfficialImage();
  return autoApproveRefusal({ nodeEnv: process.env.NODE_ENV, officialImage });
}

let officialImage: boolean | undefined;
