-- A deployment projection of the selected catalog versions. The kernel populates it with
-- its catalog SemVer resolver before starting the new roles.
CREATE TABLE IF NOT EXISTS catalog_dependency_edges (
  item_id uuid NOT NULL,
  item_version text NOT NULL,
  dependency_name text NOT NULL,
  -- Empty for a declared dependency, otherwise the stable connector template ID.
  template_id text NOT NULL DEFAULT '',
  dependency_item_id uuid,
  dependency_version text,
  PRIMARY KEY (item_id, dependency_name, template_id),
  CHECK ((dependency_item_id IS NULL) = (dependency_version IS NULL))
);

CREATE INDEX IF NOT EXISTS catalog_dependency_edges_reverse_idx
  ON catalog_dependency_edges (dependency_item_id, dependency_version, item_id)
  WHERE dependency_item_id IS NOT NULL;
