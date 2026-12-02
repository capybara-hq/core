ALTER TABLE memberships ADD COLUMN IF NOT EXISTS checklist_dismissed boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS invitations_pending_org_expiry_idx
  ON invitations (org_id, expires_at)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
