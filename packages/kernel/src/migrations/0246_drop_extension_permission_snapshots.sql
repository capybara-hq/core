-- capybara:allow-destructive revision grants govern admission and approval, and the code removes all snapshot reads and writes in this pre-release cutover
DROP TABLE IF EXISTS extension_permission_snapshots;
