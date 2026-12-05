/** Convert the deployed-extension review returned by the HTTP API into the matching approval. */
export function revisionApprovalBody(value: unknown) {
  const {
    revision,
    review: { hash, acknowledge },
  } = value as {
    revision: { version: string; sha512: string };
    review: { hash: string; acknowledge: ("server" | "browser" | "device")[] };
  };
  return {
    revision,
    reviewHash: hash,
    ...(acknowledge.length > 0
      ? { fullAccessAcknowledgement: { reviewHash: hash, realms: acknowledge } }
      : {}),
  };
}
