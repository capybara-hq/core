-- Single-login databases are no longer supported: every database runs split roles, so the
-- persisted database mode marker of 0241 has nothing left to record. No release reads it.
-- capybara:allow-destructive the kernel stopped reading database_mode in this release (pre-0.1.0, no compatibility layer); its one row holds no data
DROP TABLE IF EXISTS database_mode;
