-- SQL NULL means the launch lacks evidence. Only an admitted start can prove an omitted choice.
ALTER TABLE device_local_launches ADD COLUMN IF NOT EXISTS launch_options jsonb;

-- Match the SDK's String.trim whitespace set independently of the database locale.
ALTER TABLE device_local_launches DROP CONSTRAINT IF EXISTS device_local_launch_options_check;
ALTER TABLE device_local_launches ADD CONSTRAINT device_local_launch_options_check CHECK (
  launch_options IS NULL OR (
    launch_options = jsonb_build_object(
      'model', launch_options -> 'model', 'effort', launch_options -> 'effort'
    )
    AND (launch_options -> 'model' = 'null'::jsonb OR (
      jsonb_typeof(launch_options -> 'model') = 'string'
      AND octet_length(launch_options ->> 'model') <= 256
      AND (launch_options ->> 'model') COLLATE "C" ~ U&'[^\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'
    ))
    AND (launch_options -> 'effort' = 'null'::jsonb OR (
      jsonb_typeof(launch_options -> 'effort') = 'string'
      AND octet_length(launch_options ->> 'effort') <= 256
      AND (launch_options ->> 'effort') COLLATE "C" ~ U&'[^\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'
    ))
  )
);
