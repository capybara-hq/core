import { type SignedAdmissionReason, ToolError } from "@capybara-hq/plugin-sdk";

import { SIGNATURE_UNAVAILABLE_TEXT } from "../signing/signing-requests.service.js";

export const SIGNATURE_REFUSAL_TEXT = {
  missing:
    "This computer requires a signed approval. Ask the user to sign in Capybara, then retry.",
  bad_signature:
    "This computer could not verify the approval. Ask the user to sign the exact operation again.",
  unknown_key:
    "This computer does not recognize the signing key. Ask the user to sign with a connected key.",
  wrong_device: "The approval is for a different computer. Ask the user to sign for this computer.",
  wrong_service: "The approval is for a different service. Ask the user to sign for this service.",
  expired: "The signed approval expired. Ask the user to sign again.",
  not_yet_valid:
    "The signed approval is not valid yet. Check the clocks on the computer and deployment, then retry.",
  replayed: "The computer already used this signed approval. Ask the user to sign a new approval.",
  revoked:
    "The signed approval was revoked or predates this computer's latest enrollment. Ask the user to sign again in a couple of minutes.",
  malformed:
    "This computer could not read the signed approval. Ask the user to refresh Capybara and sign again.",
  full: "This computer has no space for another remembered approval. Ask the user to remove an existing approval and retry.",
  rate_limited:
    "This computer is receiving too many signature checks right now. Wait a moment, then retry once.",
} satisfies Record<SignedAdmissionReason, string>;

export function signatureRefusalToolError(reason: SignedAdmissionReason): ToolError {
  return new ToolError(SIGNATURE_REFUSAL_TEXT[reason]);
}

export function signatureUnavailableToolError(): ToolError {
  return new ToolError(SIGNATURE_UNAVAILABLE_TEXT);
}
