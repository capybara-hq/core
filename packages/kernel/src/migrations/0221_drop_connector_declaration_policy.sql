-- capybara:allow-destructive migration 0213 moved connector defaults into default_policy; replicas that read declaration_policy have drained (#1246)
ALTER TABLE connector_tools DROP COLUMN IF EXISTS declaration_policy;
