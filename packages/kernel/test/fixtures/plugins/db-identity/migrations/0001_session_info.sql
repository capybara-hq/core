CREATE TABLE IF NOT EXISTS session_info (kind text, login text, path text, scope text);

INSERT INTO session_info
  SELECT 'migration', current_user, current_schema(), current_setting('capybara.scope', true);
