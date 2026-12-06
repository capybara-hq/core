import { ApiError } from "../errors.js";

/**
 * A full-access acknowledgement is a person's security consent, and token writes may only narrow
 * (AGENTS.md, Platform tool; #1512): a request authenticated by a personal access token that
 * carries one is refused (403 `extension.full_access_ack_token_refused`) before anything is read
 * or written. Requests that need no acknowledgement may omit the field.
 */
export function refuseTokenAcknowledgement(
  tokenId: string | undefined,
  ack: unknown | undefined,
): void {
  if (tokenId === undefined || ack === undefined) return;
  throw new ApiError(
    "extension.full_access_ack_token_refused",
    "A personal access token cannot acknowledge full access: acknowledge full access in the web console (the permission confirm page or the plugin's update dialog), signed in as a super admin",
  );
}

/** Grant confirmation requires a person signed into the admin console. */
export function refuseTokenGrantConfirmation(tokenId: string | undefined, ack: unknown): void {
  refuseTokenAcknowledgement(tokenId, ack);
  if (tokenId !== undefined) {
    throw new ApiError(
      "forbidden",
      "Confirm extension permissions in the admin console, signed in as a super admin",
    );
  }
}
