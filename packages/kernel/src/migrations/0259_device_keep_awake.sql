-- When the machine of a device with an owner keeps itself awake (device model simplification
-- design, §6.1 "CLI after the change"): a device setting on the device page, sent to the machine
-- after each hello and on change. Null: never set, the machine's default (`while-busy`). It carries
-- no security meaning.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS keep_awake text
  CHECK (keep_awake IN ('off', 'while-busy', 'connected'));
