-- Only newly imported versions can name icons. Earlier versions keep an empty map.
ALTER TABLE capybara.catalog_item_versions
  ADD COLUMN IF NOT EXISTS icons jsonb NOT NULL DEFAULT '{}'::jsonb;
