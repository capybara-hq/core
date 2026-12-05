-- The approval seam matches installed revisions by their package digests and version, and checks
-- client component declarations in the package section. Package metadata such as the source
-- reference does not affect admission. Use the deferred epoch bump from 0234.
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS grant_epoch ON extension_packages;
CREATE CONSTRAINT TRIGGER grant_epoch
  AFTER INSERT OR UPDATE OF sha256, sha512, version, section OR DELETE ON extension_packages
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch(
    'name', 'package_name', 'size', 'blob_store', 'source', 'source_ref',
    'uploaded_by', 'created_at', 'display_name'
  );

DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_packages;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_packages
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
