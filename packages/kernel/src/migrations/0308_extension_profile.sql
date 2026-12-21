-- Only a reviewed, cold switch may change the profile. Older binaries must be drained first.
CREATE TABLE IF NOT EXISTS extension_profile (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  profile text NOT NULL,
  generation bigint NOT NULL DEFAULT 1,
  batch text
);
CREATE TABLE IF NOT EXISTS extension_profile_leases (
  incarnation uuid PRIMARY KEY,
  generation bigint NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE extension_revision_grants ADD COLUMN IF NOT EXISTS personal_storage text;
