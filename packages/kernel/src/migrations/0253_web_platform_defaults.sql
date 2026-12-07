-- Deployment preferences. The audit event records the actor separately.
CREATE TABLE IF NOT EXISTS platform_extension_point_defaults (
  point text PRIMARY KEY,
  extension text NOT NULL
);
