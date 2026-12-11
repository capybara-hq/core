-- The program run a machine's last hello named (`programRunId`, random per run of capybara-device;
-- acceptance #1556 e5). A connect naming another run means the program ended in between, and
-- capybara-device stops every host service it runs when it ends: the kernel then forgets the
-- device's host service placements no stop is owed for, so it never takes a service of the old run
-- for running. Null: no hello recorded since this column was added.
ALTER TABLE device_machines ADD COLUMN IF NOT EXISTS program_run_id text;
