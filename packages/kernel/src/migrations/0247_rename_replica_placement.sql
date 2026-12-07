-- capybara:allow-destructive rename replica placement in a stopped deployment with the matching kernel cutover
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'extension_replica_isolation'
      AND column_name = 'shadow'
  ) THEN
    ALTER TABLE extension_replica_isolation RENAME COLUMN shadow TO placement;
  END IF;
END
$$;

UPDATE extension_replica_isolation AS replica
SET placement = (
  SELECT jsonb_agg(
    (entry - 'would' - 'legacy' - 'diverges') ||
      CASE WHEN entry ? 'would'
        THEN jsonb_build_object('placement', entry->'would')
        ELSE '{}'::jsonb
      END
    ORDER BY position
  )
  FROM jsonb_array_elements(replica.placement) WITH ORDINALITY AS placements(entry, position)
)
WHERE EXISTS (
  SELECT 1 FROM jsonb_array_elements(replica.placement) AS placements(entry)
  WHERE entry ?| ARRAY['would', 'legacy', 'diverges']
);
