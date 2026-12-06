-- Existing terminal grants have no reliable revocation provenance. They require a new review.
ALTER TABLE extension_revision_grants
  ADD COLUMN IF NOT EXISTS revoked_by_keys boolean NOT NULL DEFAULT false;
