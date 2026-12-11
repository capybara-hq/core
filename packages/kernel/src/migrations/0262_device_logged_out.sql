-- When the machine of a device with an owner logged out (`capybara-device logout`, device model
-- simplification, acceptance #1556 e4): its credential was revoked from the machine, and the
-- device is shown as logged out, not offline, until a login to the same device clears it. Null:
-- never logged out, or logged in again since. The device is kept (conversations refer to it); its
-- owner removes it.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS logged_out_at timestamptz;
