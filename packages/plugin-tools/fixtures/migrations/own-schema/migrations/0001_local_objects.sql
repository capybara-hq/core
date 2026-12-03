-- SELECT * FROM capybara.accounts;
/* Avoid objects such as "a-b"."entries" and public.private_table.
   /* Nested comment: UPDATE plugin_other.entries SET id = 0; */
*/
CREATE TABLE IF NOT EXISTS PLUGIN_FIXTURE_PLUGIN.entries (
  id pg_catalog.int4,
  note text DEFAULT 'capybara.accounts',
  embedding vector(3)
);
CREATE INDEX IF NOT EXISTS entry_embedding ON "plugin_fixture_plugin".entries USING hnsw (embedding vector_cosine_ops);
WITH capybara AS (SELECT 1 AS id) SELECT capybara.id, public.note FROM entries AS public JOIN capybara ON public.id = capybara.id;
SELECT other.id FROM "plugin_fixture_plugin".entries AS other;
SELECT "table.with.dot".id FROM entries AS "table.with.dot";
SELECT pg_catalog.lower(note) FROM entries;
SELECT column_name FROM information_schema.columns WHERE table_schema = 'plugin_fixture_plugin';
-- capybara:allow-destructive fixture confirms the existing review path
DO $$ BEGIN RAISE NOTICE 'examples: public.private_table, plugin_other.entries'; END $$;
GRANT SELECT ON "plugin_fixture_plugin".entries TO example_reader;
COMMENT ON OPERATOR CLASS plain USING btree IS 'Access method names are not schemas';
CREATE FOREIGN TABLE IF NOT EXISTS imported (id integer) SERVER upstream OPTIONS (schema 'remote_namespace');
