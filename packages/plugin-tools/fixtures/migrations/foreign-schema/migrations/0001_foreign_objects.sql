-- A SELECT with two foreign sources and aliases that are not schemas.
SELECT capybara.id FROM "capybara"."accounts" AS capybara, plugin_other.entries AS other;
WITH source AS (SELECT id FROM "Quoted-Schema".entries)
INSERT INTO plugin_fixture_plugin.entries SELECT id FROM source;
UPDATE "plugin_other".entries SET id = 1;
DELETE FROM PUBLIC.private_table;
CREATE TABLE IF NOT EXISTS "other""schema".entries (id integer);
CREATE INDEX IF NOT EXISTS entry_other ON "PLUGIN_FIXTURE_PLUGIN".entries (id);
CREATE TABLE IF NOT EXISTS entries (id integer REFERENCES plugin_other.entries (id));
ALTER TABLE entries SET SCHEMA "another-schema";
SELECT public.foreign_function(id) FROM entries;
SELECT NULL::"private".foreign_type FROM entries;
DROP TABLE IF EXISTS entries, "also_foreign".entries;
-- Built-in objects can be read but cannot be migration targets.
UPDATE pg_catalog.pg_class SET relname = 'example';
CREATE FUNCTION local_read() RETURNS integer LANGUAGE SQL BEGIN ATOMIC
  SELECT id FROM "literal.schema".entries;
END;
COMMENT ON COLUMN plugin_other.entries.id IS 'Foreign column';
GRANT USAGE ON SCHEMA "Quoted-Schema" TO example_reader;
CREATE SCHEMA IF NOT EXISTS "wrong_schema";
COPY "plugin_other".entries FROM STDIN;
MERGE INTO plugin_other.entries t USING entries AS source ON t.id = source.id WHEN NOT MATCHED THEN DO NOTHING;
IMPORT FOREIGN SCHEMA remote_namespace FROM SERVER upstream INTO another_schema;
DROP OPERATOR CLASS IF EXISTS other_schema.ops USING btree;
