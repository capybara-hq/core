-- Freeze the #1180 history inventory at the reader in 7f9219a07. The helpers are local to
-- this migration's connection. Surviving event identities and replay coordinates stay intact.
-- Convert a JSON number as the JavaScript reader does. Infinity cannot pass a Zod number
-- validator. Catch PostgreSQL's underflow error for values JavaScript rounds to zero.
CREATE OR REPLACE FUNCTION pg_temp.history_number(value jsonb)
RETURNS double precision LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN
  IF jsonb_typeof(value) <> 'number' THEN RETURN NULL; END IF;
  RETURN (value #>> '{}')::double precision;
EXCEPTION WHEN numeric_value_out_of_range THEN
  IF abs((value #>> '{}')::numeric) < 1 THEN RETURN 0; END IF;
  RETURN NULL;
END
$$;

-- Match canonicalPermissionJson for the sandbox shape. Its only numeric field is a small
-- integer. An unrecognized value inside the removed location can be hashed only if its
-- number spelling is also provable. Returning NULL preserves the original digest otherwise.
CREATE OR REPLACE FUNCTION pg_temp.history_canonical_sandbox_json(value jsonb)
RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  n double precision;
  joined text;
BEGIN
  CASE jsonb_typeof(value)
    WHEN 'object' THEN
      SELECT CASE WHEN count(*) = count(part) THEN '{' || coalesce(
        string_agg(to_jsonb(key)::text || ':' || part, ',' ORDER BY key COLLATE "C"), ''
      ) || '}' END INTO joined
      FROM (
        SELECT key, pg_temp.history_canonical_sandbox_json(item) AS part
        FROM jsonb_each(value) AS entry(key, item)
      ) AS fields;
      RETURN joined;
    WHEN 'array' THEN
      SELECT CASE WHEN count(*) = count(part) THEN '[' || coalesce(
        string_agg(part, ',' ORDER BY position), ''
      ) || ']' END INTO joined
      FROM (
        SELECT position, pg_temp.history_canonical_sandbox_json(item) AS part
        FROM jsonb_array_elements(value) WITH ORDINALITY AS entry(item, position)
      ) AS items;
      RETURN joined;
    WHEN 'number' THEN
      n := pg_temp.history_number(value);
      IF n = trunc(n) AND abs(n) <= 9007199254740991 THEN RETURN (n::bigint)::text; END IF;
      RETURN NULL;
    ELSE RETURN value::text;
  END CASE;
END
$$;

CREATE OR REPLACE FUNCTION pg_temp.history_sandbox_digest(sandbox jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT encode(sha256(convert_to(
    '["permission_sandbox",2,' || pg_temp.history_canonical_sandbox_json(sandbox) || ']', 'UTF8'
  )), 'hex');
$$;

CREATE OR REPLACE FUNCTION pg_temp.history_normalized(event_type text, payload jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  scope jsonb;
  location jsonb;
BEGIN
  IF event_type = 'permission_context' AND jsonb_typeof(payload) = 'object' THEN
    IF pg_temp.history_number(payload->'version') = 1 AND NOT payload ? 'sandbox' THEN
      payload := payload || '{"version":2,"sandbox":null}';
    END IF;
    scope := payload->'scope';
    IF jsonb_typeof(scope) = 'object' AND scope ? 'location' THEN
      location := CASE scope->>'location'
        WHEN 'local' THEN '"operation"'::jsonb WHEN 'cloud' THEN '"instance"'::jsonb
        ELSE scope->'location' END;
      scope := jsonb_build_object('boundary', location) || (scope - 'location');
      IF jsonb_typeof(scope->'filesystem') = 'object' THEN
        scope := scope #- '{filesystem,readDirectories}';
      END IF;
      payload := jsonb_set(payload, '{scope}', scope);
    END IF;
    IF jsonb_typeof(payload->'sandbox') = 'object' THEN
      payload := payload #- '{sandbox,location}';
    END IF;
  ELSIF event_type = 'permission_reviewed' AND jsonb_typeof(payload->'permissionScope') = 'object' THEN
    payload := payload #- '{permissionScope,readDirectories}';
  ELSIF event_type = 'approval_requested'
    AND jsonb_typeof(payload#>'{command,permissionScope}') = 'object' THEN
    payload := payload #- '{command,permissionScope,readDirectories}';
  END IF;
  RETURN payload;
END
$$;

-- JavaScript string bounds count UTF-16 code units. PostgreSQL text counts code points.
CREATE OR REPLACE FUNCTION pg_temp.history_utf16_length(value text)
RETURNS integer LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT length(value) + length(regexp_replace(value COLLATE "C", '[^' || chr(65536) || '-' ||
    chr(1114111) || ']', '', 'g'));
$$;

CREATE OR REPLACE FUNCTION pg_temp.history_path(value text)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  part text;
  token text;
  decoded text;
  bytes bytea;
  offset_in_part integer;
BEGIN
  IF left(value, 1) <> '/' OR (value <> '/' AND right(value, 1) = '/')
    OR strpos(value, '//') > 0 OR strpos(value, chr(92)) > 0
    OR value COLLATE "C" ~ '[[:cntrl:]]' THEN
    RETURN false;
  END IF;
  FOREACH part IN ARRAY string_to_array(value, '/') LOOP
    IF part IN ('.', '..') THEN RETURN false; END IF;
    IF strpos(part, '%') = 0 THEN CONTINUE; END IF;
    bytes := ''::bytea;
    offset_in_part := 1;
    WHILE offset_in_part <= length(part) LOOP
      token := substr(part, offset_in_part, 1);
      IF token = '%' THEN
        token := substr(part, offset_in_part + 1, 2);
        -- decodeURIComponent leaves the whole segment literal if decoding fails.
        IF token COLLATE "C" !~ '^[0-9a-fA-F]{2}$' THEN
          bytes := NULL;
          EXIT;
        END IF;
        -- PostgreSQL cannot put NUL in text. Its presence in a decoded segment is allowed by
        -- the old check and is distinct from the three rejected decoded forms.
        bytes := bytes || decode(CASE WHEN token = '00' THEN '01' ELSE token END, 'hex');
        offset_in_part := offset_in_part + 3;
      ELSE
        bytes := bytes || convert_to(token, 'UTF8');
        offset_in_part := offset_in_part + 1;
      END IF;
    END LOOP;
    IF bytes IS NULL THEN CONTINUE; END IF;
    BEGIN
      decoded := convert_from(bytes, 'UTF8');
    EXCEPTION WHEN character_not_in_repertoire OR untranslatable_character THEN
      CONTINUE;
    END;
    IF decoded = '..' OR strpos(decoded, '/') > 0 OR strpos(decoded, chr(92)) > 0 THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END
$$;

-- Structural constraints below are frozen input schemas from the four inventory validators.
-- Additional properties remain allowed on objects where Zod strips them. The extra check field
-- covers refinements that do not appear in JSON Schema.
CREATE OR REPLACE FUNCTION pg_temp.history_shape(value jsonb, shape jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  field record;
  item jsonb;
  count_matches integer := 0;
  child_shapes jsonb := coalesce(shape->'oneOf', shape->'anyOf');
  kind text := shape->>'type';
  str text;
  n double precision;
  prev text;
BEGIN
  IF child_shapes IS NOT NULL THEN
    FOR item IN SELECT * FROM jsonb_array_elements(child_shapes) LOOP
      IF pg_temp.history_shape(value, item) THEN count_matches := count_matches + 1; END IF;
    END LOOP;
    IF count_matches = 0 OR (shape ? 'oneOf' AND count_matches <> 1) THEN RETURN false; END IF;
  END IF;
  IF shape ? 'const' THEN
    IF jsonb_typeof(shape->'const') = 'number' THEN
      IF pg_temp.history_number(value) IS DISTINCT FROM pg_temp.history_number(shape->'const')
      THEN RETURN false; END IF;
    ELSIF value <> shape->'const' THEN RETURN false;
    END IF;
  END IF;
  IF shape ? 'enum' AND NOT (shape->'enum') @> jsonb_build_array(value) THEN RETURN false; END IF;
  IF kind IN ('integer', 'number') THEN
    n := pg_temp.history_number(value);
    RETURN n IS NOT NULL AND (kind <> 'integer' OR n = trunc(n))
      AND (NOT shape ? 'minimum' OR n >= (shape->>'minimum')::double precision)
      AND (NOT shape ? 'maximum' OR n <= (shape->>'maximum')::double precision)
      AND (NOT shape ? 'exclusiveMinimum' OR n > (shape->>'exclusiveMinimum')::double precision);
  END IF;
  IF jsonb_typeof(shape->'type') = 'array' THEN
    RETURN (shape->'type') ? jsonb_typeof(value);
  END IF;
  IF kind IS NOT NULL AND jsonb_typeof(value) <> kind THEN RETURN false; END IF;
  CASE kind
    WHEN 'object' THEN
      IF shape ? 'required' AND NOT value ?& ARRAY(
        SELECT jsonb_array_elements_text(shape->'required')
      ) THEN RETURN false; END IF;
      FOR field IN SELECT * FROM jsonb_each(value) LOOP
        IF (shape->'properties') ? field.key THEN
          IF NOT pg_temp.history_shape(field.value, shape->'properties'->field.key) THEN
            RETURN false;
          END IF;
        ELSIF shape->'additionalProperties' = 'false'::jsonb THEN RETURN false;
        END IF;
      END LOOP;
    WHEN 'array' THEN
      IF (shape ? 'minItems' AND jsonb_array_length(value) < (shape->>'minItems')::integer)
        OR (shape ? 'maxItems' AND jsonb_array_length(value) > (shape->>'maxItems')::integer)
      THEN RETURN false; END IF;
      FOR item IN SELECT * FROM jsonb_array_elements(value) LOOP
        IF NOT pg_temp.history_shape(item, shape->'items') THEN RETURN false; END IF;
        IF shape->>'check' = 'sorted' THEN
          str := item #>> '{}';
          IF prev COLLATE "C" >= str COLLATE "C" THEN RETURN false; END IF;
          prev := str;
        END IF;
      END LOOP;
    WHEN 'string' THEN
      str := value #>> '{}';
      IF (shape ? 'minLength' AND pg_temp.history_utf16_length(str) < (shape->>'minLength')::integer)
        OR (shape ? 'maxLength' AND pg_temp.history_utf16_length(str) > (shape->>'maxLength')::integer)
        OR (shape ? 'pattern' AND str COLLATE "C" !~ (shape->>'pattern'))
      THEN RETURN false; END IF;
      CASE shape->>'check'
        WHEN 'path' THEN RETURN pg_temp.history_path(str);
        WHEN 'host' THEN
          RETURN str COLLATE "C" ~ '^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
            AND str COLLATE "C" !~ '\.(local|internal|localhost)$';
        WHEN 'reason' THEN
          -- ECMAScript trim includes BOM and excludes U+0085 (NEL).
          RETURN btrim(str, E' \t\n\r\v\f' || chr(160) || chr(5760) ||
            '           ' || chr(8232) || chr(8233) || chr(8239) || chr(8287) ||
            chr(12288) || chr(65279)) <> '';
        WHEN 'justification' THEN RETURN length(str) <= 500;
        ELSE NULL;
      END CASE;
    ELSE NULL;
  END CASE;
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION pg_temp.history_permission_context(p jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  availability jsonb := p->'availability';
  scope jsonb := nullif(p->'scope', 'null'::jsonb);
  sandbox jsonb := nullif(p->'sandbox', 'null'::jsonb);
  selected text := p->>'selectedProfile';
  effective text := p->>'effectiveProfile';
  boundary text := scope->>'boundary';
  filesystem jsonb := scope->'filesystem';
  network jsonb := scope->'network';
  outer_network jsonb := scope->'outerNetwork';
  host_count integer := coalesce(jsonb_array_length(network->'hosts'), 0);
BEGIN
  IF ((p->>'profileRevision') IS NULL) <> (selected IS NULL) THEN RETURN false; END IF;
  IF availability->>'state' = 'unavailable' THEN
    IF effective IS NOT NULL OR p->>'deviceId' IS NOT NULL OR p->>'scopeRevision' IS NOT NULL
      OR p->>'authorityRevision' IS NOT NULL OR scope IS NOT NULL THEN RETURN false; END IF;
    IF availability->>'cause' = 'actor-device-access' THEN
      IF selected IS NOT NULL OR availability->>'reason' NOT IN (
        'This run''s actor cannot use the selected device',
        'The selected device belongs to the conversation''s owner, and this run''s account is not its owner, so this run continues without the device'
      ) THEN RETURN false; END IF;
    ELSIF availability->>'reason' <> 'Choose a device to run device operations' THEN
      RETURN false;
    END IF;
  ELSIF selected IS NULL OR effective IS NULL OR p->>'deviceId' IS NULL
    OR p->>'scopeRevision' IS NULL OR p->>'authorityRevision' IS NULL THEN RETURN false;
  END IF;
  IF (scope IS NOT NULL) <> (availability->>'state' = 'supported')
    OR (sandbox IS NOT NULL AND availability->>'state' <> 'supported') THEN RETURN false; END IF;
  IF effective IS NOT NULL THEN
    IF p->>'execution' = 'scheduled' AND effective <> 'request-approval' THEN RETURN false; END IF;
    IF p->>'execution' = 'interactive' AND (
      (selected = 'full-access' AND effective NOT IN ('full-access', 'approve-for-me'))
      OR (selected <> 'full-access' AND selected <> effective)
    ) THEN RETURN false; END IF;
  END IF;
  IF scope IS NULL THEN RETURN true; END IF;
  IF effective = 'full-access' AND sandbox IS NULL THEN
    IF filesystem->>'kind' <> 'device' OR network->>'kind' <> 'environment' THEN RETURN false; END IF;
  ELSIF filesystem->>'kind' <> 'scoped' OR network->>'kind' = 'environment' THEN RETURN false;
  END IF;
  IF sandbox IS NOT NULL AND (
    sandbox->>'boundary' <> boundary OR sandbox->>'workingRoot' <> scope->>'workingRoot'
    OR sandbox->'outerNetwork' <> outer_network OR sandbox#>>'{network,kind}' <> network->>'kind'
    OR pg_temp.history_number(sandbox#>'{network,hostsCount}') <> host_count
    OR (boundary = 'instance' AND (
      sandbox->'outsideSandbox' = 'true'::jsonb OR sandbox->'perCallHosts' = 'true'::jsonb
    ))
  ) THEN RETURN false; END IF;
  IF filesystem->>'kind' = 'scoped'
    AND NOT (filesystem->'writeDirectories') ? (scope->>'workingRoot') THEN RETURN false; END IF;
  IF (boundary = 'operation') <> (outer_network->>'kind' = 'host-environment')
    OR (network->>'kind' = 'open-public' AND outer_network->>'kind' IN ('none', 'allowlist'))
  THEN RETURN false; END IF;
  IF boundary = 'instance' AND network->>'kind' = 'allowlist' THEN
    IF outer_network->>'kind' = 'none' THEN RETURN false; END IF;
    IF outer_network->>'kind' = 'allowlist' AND EXISTS (
      SELECT FROM jsonb_array_elements_text(network->'hosts') AS inner_host(host)
      WHERE NOT EXISTS (
        SELECT FROM jsonb_array_elements_text(outer_network->'hosts') AS outer_host(pattern)
        WHERE pattern = host OR (left(pattern, 2) = '*.' AND ends_with(host, substr(pattern, 2)))
      )
    ) THEN RETURN false; END IF;
  END IF;
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION pg_temp.history_event_incompatible(
  event_type text, original jsonb, normalized jsonb, shape jsonb
) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN event_type = 'device_paths' AND NOT (
      jsonb_typeof(original) = 'object' AND original ? 'permissionContextVersion'
    ) THEN true
    WHEN NOT coalesce(pg_temp.history_shape(normalized, shape), false) THEN true
    WHEN event_type = 'permission_context' THEN NOT pg_temp.history_permission_context(normalized)
    ELSE false END;
$$;

CREATE OR REPLACE FUNCTION pg_temp.history_old_sandbox_matches(
  call jsonb, context_seq double precision, old_digest text
) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT pg_temp.history_number(call#>'{request,permissionContext,version}') = 1
    AND pg_temp.history_number(call#>'{request,permissionContext,contextSeq}') = context_seq
    AND call#>'{request,permissionContext,sandbox}' = to_jsonb(old_digest);
$$;

CREATE TEMP TABLE IF NOT EXISTS history_event_shapes (type text PRIMARY KEY, shape jsonb NOT NULL) ON COMMIT DROP;

INSERT INTO history_event_shapes (type, shape) VALUES
  ('permission_reviewed', $shape$
    {
      "type": "object",
      "required": ["binding", "permissionScope", "scopeKind", "candidateHash", "outcome", "reason", "decisionSource"],
      "properties": {
        "binding": {
          "type": "object",
          "properties": {
            "orgId": {"type": "string"},
            "rootConversationId": {"type": "string"},
            "conversationId": {"type": "string"},
            "deviceId": {"type": "string"},
            "accountId": {"type": "string"},
            "runId": {"type": "string"},
            "callId": {"type": "string"},
            "toolKey": {"type": "string"},
            "specHash": {"type": "string"},
            "callInputHash": {"type": "string"},
            "resolvedInputHash": {"type": "string"},
            "profile": {"type": "string", "enum": ["request-approval", "approve-for-me", "full-access"]},
            "profileRevision": {"type": "integer", "minimum": 0, "maximum": 9007199254740991},
            "scopeRevision": {"type": "string"},
            "authorityRevision": {"type": "string"}
          },
          "required": [
            "orgId",
            "rootConversationId",
            "conversationId",
            "deviceId",
            "accountId",
            "runId",
            "callId",
            "toolKey",
            "specHash",
            "callInputHash",
            "resolvedInputHash",
            "profile",
            "profileRevision",
            "scopeRevision",
            "authorityRevision"
          ],
          "additionalProperties": false
        },
        "permissionScope": {
          "type": "object",
          "properties": {
            "writeDirectories": {"maxItems": 64, "type": "array", "items": {"type": "string", "maxLength": 4096}},
            "hosts": {"maxItems": 100, "type": "array", "items": {"type": "string", "maxLength": 253}}
          },
          "required": ["writeDirectories", "hosts"],
          "additionalProperties": false
        },
        "targetPath": {"type": "string", "maxLength": 4096},
        "scopeKind": {"type": "string", "enum": ["directories-and-hosts", "sandbox-escalation", "loopback-port", "site-access"]},
        "escalation": {
          "type": "object",
          "properties": {
            "justification": {"type": "string", "minLength": 1, "check": "justification"},
            "background": {"type": "boolean", "const": true},
            "maxSeconds": {"type": "integer", "exclusiveMinimum": 0, "maximum": 9007199254740991}
          },
          "required": ["justification"],
          "additionalProperties": false
        },
        "candidateHash": {"type": "string"},
        "outcome": {"type": "string", "enum": ["allow", "ask", "deny"]},
        "reason": {"type": "string"},
        "decisionSource": {"type": "string", "enum": ["review-model", "rule", "full-access"]},
        "crossing": {"type": "string", "enum": ["directory", "host", "outside-sandbox", "loopback-port", "site-access"]},
        "sensitive": {"type": "array", "items": {"type": "string"}},
        "site": {
          "type": "object",
          "properties": {
            "service": {"type": "string"},
            "action": {"type": "string", "enum": ["evaluate", "storage-read", "storage-clear", "permission-grant"]},
            "origin": {"type": "string", "maxLength": 300},
            "detailSha256": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
            "attempt": {"type": "integer", "exclusiveMinimum": 0, "maximum": 9007199254740991}
          },
          "required": ["service", "action", "origin", "detailSha256", "attempt"]
        },
        "loopback": {
          "type": "object",
          "properties": {
            "service": {"type": "string"},
            "port": {"type": "integer", "minimum": 1, "maximum": 65535},
            "readyRerunAttempt": {"type": "integer", "exclusiveMinimum": 0, "maximum": 9007199254740991}
          },
          "required": ["service", "port"]
        }
      }
    }
  $shape$::jsonb),
  ('approval_requested', $shape$
    {
      "type": "object",
      "required": ["step", "callId", "approvalId", "toolKey", "expiresAt", "requestedFor", "approverRole"],
      "properties": {
        "step": {"type": "integer", "minimum": 0, "maximum": 9007199254740991},
        "callId": {"type": "string"},
        "approvalId": {"type": "string"},
        "toolKey": {"type": "string"},
        "expiresAt": {"type": "string"},
        "policy": {"type": "string", "enum": ["agent", "connector", "member", "default", "role", "org", "fixed"]},
        "network": {
          "type": "object",
          "properties": {
            "hosts": {
              "minItems": 1,
              "maxItems": 20,
              "type": "array",
              "items": {"type": "string", "minLength": 1, "maxLength": 255}
            }
          },
          "required": ["hosts"]
        },
        "git": {
          "type": "object",
          "properties": {
            "host": {"type": "string", "minLength": 1, "maxLength": 255},
            "repo": {"type": "string", "minLength": 1, "maxLength": 191},
            "refs": {"maxItems": 20, "type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 255}}
          },
          "required": ["host", "repo", "refs"]
        },
        "command": {
          "type": "object",
          "properties": {
            "permissionScope": {
              "type": "object",
              "properties": {
                "writeDirectories": {"maxItems": 64, "type": "array", "items": {"type": "string", "maxLength": 4096}},
                "hosts": {"maxItems": 100, "type": "array", "items": {"type": "string", "maxLength": 253}}
              },
              "required": ["writeDirectories", "hosts"],
              "additionalProperties": false
            },
            "targetPath": {"type": "string", "maxLength": 4096},
            "candidateHash": {"type": "string"},
            "escalation": {
              "type": "object",
              "properties": {
                "justification": {"type": "string", "minLength": 1, "check": "justification"},
                "background": {"type": "boolean", "const": true},
                "maxSeconds": {"type": "integer", "exclusiveMinimum": 0, "maximum": 9007199254740991}
              },
              "required": ["justification"],
              "additionalProperties": false
            },
            "workingRoot": {"type": "string", "maxLength": 4096},
            "kind": {"type": "string", "enum": ["command", "write", "read"]},
            "profile": {"type": "string", "enum": ["request-approval", "approve-for-me", "full-access"]},
            "command": {"type": "string", "maxLength": 2000},
            "path": {"type": "string", "maxLength": 4096},
            "rule": {"anyOf": [{"type": "string", "maxLength": 200}, {"type": "null"}]},
            "reason": {"type": "string", "maxLength": 2000},
            "mode": {"type": "string", "enum": ["auto", "sandbox"]}
          },
          "required": ["kind", "command", "rule", "reason", "mode"],
          "additionalProperties": false
        },
        "site": {
          "type": "object",
          "properties": {
            "service": {"type": "string"},
            "action": {"type": "string", "enum": ["evaluate", "storage-read", "storage-clear", "permission-grant"]},
            "origin": {"type": "string", "maxLength": 300}
          },
          "required": ["service", "action", "origin"]
        },
        "loopback": {
          "type": "object",
          "properties": {
            "service": {"type": "string"},
            "port": {"type": "integer", "minimum": 1, "maximum": 65535},
            "database": {"type": "boolean"}
          },
          "required": ["service", "port", "database"]
        },
        "secureInput": {
          "type": "object",
          "properties": {
            "target": {
              "type": "object",
              "properties": {
                "zh": {"type": "string", "minLength": 1, "maxLength": 200},
                "en": {"type": "string", "minLength": 1, "maxLength": 200}
              },
              "required": ["zh", "en"]
            },
            "fields": {
              "minItems": 1,
              "maxItems": 32,
              "type": "array",
              "items": {"type": "string", "minLength": 1, "maxLength": 200}
            }
          },
          "required": ["target", "fields"]
        },
        "requestedFor": {"type": ["string", "null"]},
        "approverRole": {"anyOf": [{"type": "string", "enum": ["guest", "member", "admin", "owner"]}, {"type": "null"}]}
      }
    }
  $shape$::jsonb),
  ('permission_context', $shape$
    {
      "type": "object",
      "required": [
        "version",
        "rootConversationId",
        "profileRevision",
        "selectedProfile",
        "effectiveProfile",
        "execution",
        "inherited",
        "deviceId",
        "scopeRevision",
        "authorityRevision",
        "availability",
        "scope",
        "sandbox"
      ],
      "additionalProperties": false,
      "properties": {
        "version": {"type": "number", "const": 2},
        "rootConversationId": {
          "type": "string",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        "profileRevision": {"anyOf": [{"type": "integer", "minimum": 0, "maximum": 9007199254740991}, {"type": "null"}]},
        "selectedProfile": {"anyOf": [{"enum": ["request-approval", "approve-for-me", "full-access"]}, {"type": "null"}]},
        "effectiveProfile": {"anyOf": [{"enum": ["request-approval", "approve-for-me", "full-access"]}, {"type": "null"}]},
        "execution": {"type": "string", "enum": ["interactive", "scheduled"]},
        "inherited": {"type": "boolean"},
        "deviceId": {
          "anyOf": [
            {
              "type": "string",
              "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
            },
            {"type": "null"}
          ]
        },
        "scopeRevision": {"anyOf": [{"type": "string", "minLength": 1, "maxLength": 256}, {"type": "null"}]},
        "authorityRevision": {"anyOf": [{"type": "string", "minLength": 1, "maxLength": 256}, {"type": "null"}]},
        "availability": {
          "oneOf": [
            {
              "type": "object",
              "properties": {"state": {"type": "string", "const": "supported"}},
              "required": ["state"],
              "additionalProperties": false
            },
            {
              "type": "object",
              "properties": {
                "state": {"type": "string", "enum": ["unsupported", "unprobed"]},
                "reason": {"type": "string", "minLength": 1, "maxLength": 1000, "check": "reason"}
              },
              "required": ["state", "reason"],
              "additionalProperties": false
            },
            {
              "type": "object",
              "properties": {
                "state": {"type": "string", "const": "unavailable"},
                "cause": {"type": "string", "enum": ["no-device", "actor-device-access"]},
                "reason": {"type": "string", "minLength": 1, "maxLength": 1000, "check": "reason"}
              },
              "required": ["state", "cause", "reason"],
              "additionalProperties": false
            }
          ]
        },
        "scope": {
          "anyOf": [
            {
              "type": "object",
              "properties": {
                "boundary": {"type": "string", "enum": ["operation", "instance"]},
                "workingRoot": {"type": "string", "minLength": 1, "maxLength": 4096, "check": "path"},
                "filesystem": {
                  "oneOf": [
                    {
                      "type": "object",
                      "properties": {"kind": {"type": "string", "const": "device"}},
                      "required": ["kind"],
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "properties": {
                        "kind": {"type": "string", "const": "scoped"},
                        "writeDirectories": {
                          "minItems": 1,
                          "maxItems": 64,
                          "type": "array",
                          "items": {"type": "string", "minLength": 1, "maxLength": 4096, "check": "path"},
                          "check": "sorted"
                        }
                      },
                      "required": ["kind", "writeDirectories"],
                      "additionalProperties": false
                    }
                  ]
                },
                "network": {
                  "oneOf": [
                    {
                      "type": "object",
                      "properties": {"kind": {"type": "string", "const": "none"}},
                      "required": ["kind"],
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "properties": {"kind": {"type": "string", "const": "environment"}},
                      "required": ["kind"],
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "properties": {
                        "kind": {"type": "string", "const": "allowlist"},
                        "hosts": {
                          "minItems": 1,
                          "maxItems": 100,
                          "type": "array",
                          "items": {"type": "string", "maxLength": 253, "check": "host"},
                          "check": "sorted"
                        }
                      },
                      "required": ["kind", "hosts"],
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "properties": {"kind": {"type": "string", "const": "open-public"}},
                      "required": ["kind"],
                      "additionalProperties": false
                    }
                  ]
                },
                "outerNetwork": {
                  "oneOf": [
                    {
                      "type": "object",
                      "properties": {"kind": {"type": "string", "const": "host-environment"}},
                      "required": ["kind"],
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "properties": {"kind": {"type": "string", "const": "none"}},
                      "required": ["kind"],
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "properties": {"kind": {"type": "string", "const": "open-public"}},
                      "required": ["kind"],
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "properties": {
                        "kind": {"type": "string", "const": "allowlist"},
                        "hosts": {
                          "minItems": 1,
                          "maxItems": 100,
                          "type": "array",
                          "items": {"type": "string", "maxLength": 253, "check": "host"},
                          "check": "sorted"
                        }
                      },
                      "required": ["kind", "hosts"],
                      "additionalProperties": false
                    }
                  ]
                }
              },
              "required": ["boundary", "workingRoot", "filesystem", "network", "outerNetwork"],
              "additionalProperties": false
            },
            {"type": "null"}
          ]
        },
        "sandbox": {
          "anyOf": [
            {
              "type": "object",
              "properties": {
                "boundary": {"type": "string", "enum": ["operation", "instance"]},
                "workingRoot": {"type": "string", "minLength": 1, "maxLength": 4096},
                "network": {
                  "type": "object",
                  "properties": {
                    "kind": {"type": "string", "enum": ["none", "allowlist", "open-public"]},
                    "hostsCount": {"type": "integer", "minimum": 0, "maximum": 1000}
                  },
                  "required": ["kind", "hostsCount"],
                  "additionalProperties": false
                },
                "outsideSandbox": {"type": "boolean"},
                "outerNetwork": {
                  "oneOf": [
                    {
                      "type": "object",
                      "properties": {"kind": {"type": "string", "const": "host-environment"}},
                      "required": ["kind"],
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "properties": {"kind": {"type": "string", "const": "none"}},
                      "required": ["kind"],
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "properties": {"kind": {"type": "string", "const": "open-public"}},
                      "required": ["kind"],
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "properties": {
                        "kind": {"type": "string", "const": "allowlist"},
                        "hosts": {
                          "minItems": 1,
                          "maxItems": 100,
                          "type": "array",
                          "items": {"type": "string", "maxLength": 253, "check": "host"},
                          "check": "sorted"
                        }
                      },
                      "required": ["kind", "hosts"],
                      "additionalProperties": false
                    }
                  ]
                },
                "perCallHosts": {"type": "boolean"}
              },
              "required": ["boundary", "workingRoot", "network", "outsideSandbox", "outerNetwork"],
              "additionalProperties": false
            },
            {"type": "null"}
          ]
        }
      }
    }
  $shape$::jsonb),
  ('device_paths', $shape$
    {
      "type": "object",
      "required": ["permissionContextVersion", "deviceId", "roots", "workingRoot"],
      "additionalProperties": false,
      "properties": {
        "permissionContextVersion": {"type": "number", "const": 1},
        "deviceId": {
          "type": "string",
          "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        },
        "roots": {
          "type": "object",
          "properties": {
            "workspace": {"type": "string", "minLength": 1, "maxLength": 4096, "check": "path"},
            "skills": {"type": "string", "minLength": 1, "maxLength": 4096, "check": "path"},
            "tmp": {"type": "string", "minLength": 1, "maxLength": 4096, "check": "path"}
          },
          "required": ["workspace", "skills", "tmp"],
          "additionalProperties": false
        },
        "workingRoot": {"type": "string", "minLength": 1, "maxLength": 4096, "check": "path"}
      }
    }
  $shape$::jsonb);

-- Hold the selection and the rows checked before deletion stable through the cutover.
LOCK TABLE conversations, conversation_events, runs, approvals, permission_call_grants,
  sandbox_operation_intents, device_conversation_notices IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE IF NOT EXISTS history_missing_depths ON COMMIT DROP AS
SELECT c.id, coalesce(
  p.kind IS DISTINCT FROM 'subagent' AND p.id IS NOT NULL
  AND p.parent_conversation_id IS NULL AND p.subagent_depth = 0,
  false
) AS convertible
FROM conversations c
LEFT JOIN conversations p ON p.id = c.parent_conversation_id AND p.org_id = c.org_id
WHERE c.kind = 'subagent' AND c.subagent_depth = 0;

CREATE TEMP TABLE IF NOT EXISTS history_checked_events ON COMMIT DROP AS
SELECT e.conversation_id, e.seq, e.type, e.payload AS original,
  pg_temp.history_normalized(e.type, e.payload) AS normalized, s.shape
FROM conversation_events e JOIN history_event_shapes s ON s.type = e.type;

CREATE TEMP TABLE IF NOT EXISTS history_delete_conversations (id text PRIMARY KEY) ON COMMIT DROP;
INSERT INTO history_delete_conversations
WITH RECURSIVE direct AS (
  SELECT conversation_id AS id FROM history_checked_events
  WHERE pg_temp.history_event_incompatible(type, original, normalized, shape)
  UNION
  SELECT id FROM history_missing_depths WHERE NOT convertible
), tree AS (
  SELECT id FROM direct
  UNION
  SELECT c.id FROM conversations c JOIN tree t ON c.parent_conversation_id = t.id
)
SELECT id FROM tree;

CREATE TEMP TABLE IF NOT EXISTS history_delete_runs (id text PRIMARY KEY) ON COMMIT DROP;
INSERT INTO history_delete_runs
SELECT r.id FROM runs r JOIN history_delete_conversations c ON c.id = r.conversation_id;

CREATE TEMP TABLE IF NOT EXISTS history_delete_approvals (id text PRIMARY KEY) ON COMMIT DROP;
INSERT INTO history_delete_approvals
SELECT a.id FROM approvals a
WHERE a.conversation_id IN (SELECT id FROM history_delete_conversations)
   OR a.run_id IN (SELECT id FROM history_delete_runs);

CREATE TEMP TABLE IF NOT EXISTS history_delete_grants (id uuid PRIMARY KEY) ON COMMIT DROP;
INSERT INTO history_delete_grants
SELECT g.id FROM permission_call_grants g
WHERE g.root_conversation_id IN (SELECT id FROM history_delete_conversations)
   OR g.conversation_id IN (SELECT id FROM history_delete_conversations)
   OR g.run_id IN (SELECT id FROM history_delete_runs)
   OR g.approval_id IN (SELECT id FROM history_delete_approvals);

CREATE TEMP TABLE IF NOT EXISTS history_delete_operations ON COMMIT DROP AS
SELECT operation_id, state, revoke_acknowledged FROM sandbox_operation_intents
WHERE root_conversation_id IN (SELECT id FROM history_delete_conversations)
   OR conversation_id IN (SELECT id FROM history_delete_conversations)
   OR run_id IN (SELECT id FROM history_delete_runs)
   OR permission_grant_id IN (SELECT id FROM history_delete_grants);

-- capybara:allow-destructive Guard every deletion and rewrite below with exact verified export coverage and settled device work.
DO $$
DECLARE
  exported text[];
BEGIN
  IF to_regclass('capybara._history_export_0210') IS NOT NULL THEN
    SELECT conversation_ids INTO exported FROM _history_export_0210 FOR SHARE;
  END IF;

  IF exported IS NULL THEN
    IF EXISTS (SELECT FROM history_delete_conversations) THEN
      RAISE EXCEPTION '0210 history export receipt is missing. Follow the conversation history cutover in docs/deploy/upgrade.md.';
    END IF;
  ELSIF EXISTS (
    (SELECT id FROM history_delete_conversations EXCEPT SELECT unnest(exported))
    UNION ALL
    (SELECT unnest(exported) EXCEPT SELECT id FROM history_delete_conversations)
  ) THEN
    RAISE EXCEPTION '0210 history export does not match the SQL deletion set. Follow docs/deploy/upgrade.md.';
  END IF;

  IF EXISTS (
    SELECT FROM history_delete_operations
    WHERE state <> 'completed' AND NOT (state = 'revoked' AND revoke_acknowledged)
  ) THEN
    RAISE EXCEPTION '0210 has unsettled sandbox operations for histories selected for deletion.';
  END IF;

  IF EXISTS (
    SELECT FROM device_conversation_notices
    WHERE conversation_id IN (SELECT id FROM history_delete_conversations)
  ) THEN
    RAISE EXCEPTION '0210 has pending device notices for histories selected for deletion.';
  END IF;
END
$$;

-- capybara:allow-destructive Retire settled operations for the deleted history and release grant FKs. Payload chunks cascade.
DELETE FROM sandbox_operation_intents WHERE operation_id IN (SELECT operation_id FROM history_delete_operations);

-- capybara:allow-destructive Call grants belong to the deleted history and otherwise block conversation, run and approval cascades.
DELETE FROM permission_call_grants WHERE id IN (SELECT id FROM history_delete_grants);

-- capybara:allow-destructive Remove inbox rows whose in-app link points directly to a deleted conversation in that org.
DELETE FROM inbox_items i USING conversations c, history_delete_conversations d
WHERE c.id = d.id AND i.org_id = c.org_id
  AND split_part(split_part(i.link, '#', 1), '?', 1) = '/chat/' || c.id;

-- capybara:allow-destructive Remove the exact subject-to-conversation bindings of deleted histories; retain automations and subjects.
DELETE FROM automation_conversations WHERE conversation_id IN (SELECT id FROM history_delete_conversations);

-- capybara:allow-destructive Retired run causes must not authorize a fresh trigger after their owning run is removed.
DELETE FROM trigger_cause_handles WHERE run_id IN (SELECT id FROM history_delete_runs);

-- Eval results are independent records; clear their optional live transcript link as the eval
-- retention worker does. Automation run history and trigger/audit provenance are retained.
UPDATE eval_results SET eval_conversation_id = NULL
WHERE eval_conversation_id IN (SELECT id FROM history_delete_conversations);

-- capybara:allow-destructive Remove only the approved incompatible conversations and their descendants with FK-owned metadata.
DELETE FROM conversations WHERE id IN (SELECT id FROM history_delete_conversations);

-- Rebase only a digest that exactly authenticates the old sandbox object at the call's
-- effective context locator. This preserves genuine mismatches and all other request metadata.
WITH digests AS MATERIALIZED (
  SELECT h.conversation_id, h.seq,
    pg_temp.history_sandbox_digest(h.original->'sandbox') AS original,
    pg_temp.history_sandbox_digest(h.normalized->'sandbox') AS normalized
  FROM history_checked_events h
  WHERE h.type = 'permission_context' AND (h.original->'sandbox') ? 'location'
    AND NOT EXISTS (SELECT FROM history_delete_conversations d WHERE d.id = h.conversation_id)
)
UPDATE conversation_events e SET payload = jsonb_set(
  e.payload, '{request,permissionContext,sandbox}', to_jsonb(d.normalized), false
)
FROM digests d
WHERE e.conversation_id = d.conversation_id AND e.type = 'model_call'
  AND d.original IS NOT NULL AND d.normalized IS NOT NULL AND d.original <> d.normalized
  AND e.seq > d.seq
  AND pg_temp.history_number(e.payload#>'{request,toSeq}') >= d.seq
  AND pg_temp.history_old_sandbox_matches(e.payload, d.seq::double precision, d.original)
  AND NOT EXISTS (
    SELECT FROM conversation_events later
    WHERE later.conversation_id = e.conversation_id AND later.type = 'permission_context'
      AND later.seq > d.seq AND later.seq < e.seq
      AND later.seq <= pg_temp.history_number(e.payload#>'{request,toSeq}')
  );

UPDATE conversation_events e SET payload = h.normalized
FROM history_checked_events h
WHERE e.conversation_id = h.conversation_id AND e.seq = h.seq
  AND h.original IS DISTINCT FROM h.normalized;

-- Saved cases keep their own history, even when their source has disappeared. Materialize the
-- same known conversions there. Cases containing incompatible events keep the original snapshot.
CREATE OR REPLACE FUNCTION pg_temp.history_normalized_case_events(events jsonb)
RETURNS jsonb LANGUAGE sql STABLE STRICT AS $$
  WITH items AS MATERIALIZED (
    SELECT e, ordinal, e->>'type' AS type, e->'payload' AS payload,
      pg_temp.history_number(e->'seq') AS seq,
      pg_temp.history_normalized(e->>'type', e->'payload') AS normalized
    FROM jsonb_array_elements(events) WITH ORDINALITY AS entries(e, ordinal)
  ), digests AS MATERIALIZED (
    SELECT seq, ordinal, (payload->'sandbox') ? 'location' AS changed,
      CASE WHEN (payload->'sandbox') ? 'location'
        THEN pg_temp.history_sandbox_digest(payload->'sandbox') END AS original,
      CASE WHEN (payload->'sandbox') ? 'location'
        THEN pg_temp.history_sandbox_digest(normalized->'sandbox') END AS replacement
    FROM items WHERE type = 'permission_context'
  )
  SELECT CASE WHEN EXISTS (
    SELECT FROM items i JOIN pg_temp.history_event_shapes s ON s.type = i.type
    WHERE pg_temp.history_event_incompatible(i.type, i.payload, i.normalized, s.shape)
  ) THEN events ELSE coalesce((
    SELECT jsonb_agg(CASE
      WHEN i.type = 'model_call' AND d.changed AND d.replacement IS NOT NULL
        AND pg_temp.history_old_sandbox_matches(i.payload, d.seq, d.original)
      THEN jsonb_set(i.e, '{payload,request,permissionContext,sandbox}', to_jsonb(d.replacement), false)
      WHEN i.normalized IS NOT NULL AND i.normalized IS DISTINCT FROM i.payload
      THEN jsonb_set(i.e, '{payload}', i.normalized, false)
      ELSE i.e END ORDER BY i.ordinal)
    FROM items i
    LEFT JOIN LATERAL (
      SELECT * FROM digests d
      WHERE i.type = 'model_call' AND d.seq < i.seq
        AND d.seq <= pg_temp.history_number(i.payload#>'{request,toSeq}')
      ORDER BY d.seq DESC, d.ordinal LIMIT 1
    ) d ON true
  ), '[]'::jsonb) END;
$$;

WITH cases AS MATERIALIZED (
  SELECT id, pg_temp.history_normalized_case_events(snapshot->'events') AS events
  FROM eval_cases WHERE jsonb_typeof(snapshot->'events') = 'array'
)
UPDATE eval_cases c SET snapshot = jsonb_set(c.snapshot, '{events}', cases.events, false)
FROM cases WHERE c.id = cases.id AND c.snapshot->'events' IS DISTINCT FROM cases.events;

UPDATE runs SET compact_origin = 'manual' WHERE compact AND compact_origin IS NULL;

UPDATE conversations c SET subagent_depth = 1
FROM history_missing_depths d WHERE c.id = d.id AND d.convertible;
