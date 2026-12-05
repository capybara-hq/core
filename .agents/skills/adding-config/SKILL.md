---
name: adding-config
description: 'Use when adding or changing a kernel config option (KernelConfigSchema in packages/kernel/src/config/schema.ts): field meta (hot / secret / description), the rules for deriving environment variable names, and regenerating docs/config.md.'
---

# Adding a kernel config option

Kernel config has a single source of definition: `KernelConfigSchema` (Zod 4) in `packages/kernel/src/config/schema.ts`. An extension's deployment-level config is not added here; it goes in the extension manifest's `config.deployment` (see `.agents/skills/writing-extensions`): its fields are org-overridable by default, `platformOnly(schema)` (`x-platform-only`) marks a field or the whole schema platform-only, and there is no `config.org`.

## Rules from AGENTS.md

AGENTS.md keeps one line per rule below and points here; this is the full text a change in this area must keep and a reviewer applies.

- **Config:** env prefix `CAPYBARA_`, nesting with `__`, env wins. Database URLs are secret and
  non-hot. `db.url` is the runtime connection, `db.migrationUrl` is passed only to the one-shot
  core migrator. `db.mode` (`single` or `split`) is not secret, is read by every role and is
  confirmed by the conversion's persisted marker. In split mode the extension endpoint derives
  from `db.url`; `db.extensionsUrl`, `db.extensionCredentialsDir` and the shared
  `capybara_extensions` login are gone. `db.provisionerUrl` (the `capybara_provisioner` login) is
  secret and not hot and is passed to init and the worker only: the first elevated database URL a
  long-running role holds. `db.extensionProvisioningUrl` (the bootstrap administrator) is only the
  one-shot conversion's input in init. Split mode needs PostgreSQL 16+, one Capybara database
  per cluster per `capybara_provisioner`, and no other database in the cluster granting PUBLIC
  CONNECT. Serving and administrative
  processes with split roles verify the migration journal read-only before using the runtime URL.
  Extension deployment config may
  also live in PG (env > file / Nacos > PG > default); invalid extension config never fails startup.
  Deployment fields are org-overridable by default; `platformOnly(schema)` (`x-platform-only`) marks
  a field or the whole schema platform-only (hidden from orgs); there is no `config.org`: orgs
  follow the platform until they save a copy of the overridable fields, and every org-bound
  extension call carries the effective config for the org.
  Permission and isolation fields: `extensionPermissions.autoApprove` grants declared permissions,
  full access included, for development only (a startup banner, grants with source `auto`) and is
  refused in official images and with `NODE_ENV=production`; `bootstrap.approvedReviews` records
  the operator's consent to a bootstrap review hash, never more than the hash covers;
  `extensionHost.isolation` decides the host profile a permission review binds (configured on any
  live replica or not, never its readiness); `extensionHost.capacity` takes a preset and an
  invalid capacity value or override falls back to the preset; `net.privateEndpoints` aliases are the only private
  destinations an extension's `ctx.net` reaches outside an org.

## Steps

1. Add the field to `KernelConfigSchema`, **and give every field a `meta`**:

   ```ts
   // use the meta() from the same file in schema.ts
   timeoutMs: z
     .number()
     .int()
     .positive()
     .default(5000)
     .meta(meta({ description: "Upstream request timeout in milliseconds" })),
   ```

   `meta` fields:
   - `description` (required): one English sentence; it goes into the generated docs.
   - `secret: true`: a sensitive value (connection string, key, token). The docs do not show its default, and logs and error messages must not echo its value.
   - `hot: true`: allows hot reload. Only set it on fields that can safely take effect at runtime (such as `log.level`); by default a field is not hot, and changing it needs a restart.

2. Give sensible fields `.default(...)`; required fields get no default. Nested objects follow the existing style (`z.object({...}).prefault({} as never)` or `.default({...})`).
3. Regenerate the config docs and commit them:

   ```bash
   pnpm gen:config-docs      # writes docs/config.md
   ```

   `pnpm check:config-docs` (part of `pnpm check`) reports `config-docs-stale` when `docs/config.md` disagrees with the schema; do not edit that file by hand.
4. Changes that affect a release get a changeset (`pnpm changeset`; for the kernel usually minor).

## How environment variable names are derived

The rules (consistent with `packages/kernel/src/config/env.ts`):

- Prefix `CAPYBARA_`;
- levels of nesting are joined with a **double underscore** `__`;
- each segment is converted from camelCase to SNAKE_CASE (upper case): `poolMax` -> `POOL_MAX`.
- two record keys are kebab-case names, converted snake -> kebab instead: the extension name under
  `extensionConfig` and the alias under `net.privateEndpoints` (`OBJECT_STORE` -> `object-store`).

| Config path | Environment variable |
|---|---|
| `db.url` | `CAPYBARA_DB__URL` |
| `db.poolMax` | `CAPYBARA_DB__POOL_MAX` |
| `http.port` | `CAPYBARA_HTTP__PORT` |
| `masterKey` | `CAPYBARA_MASTER_KEY` |
| `extensionConfig` | `CAPYBARA_EXTENSION_CONFIG` |
| new `upstream.timeoutMs` | `CAPYBARA_UPSTREAM__TIMEOUT_MS` |
| `net.privateEndpoints.object-store.origin` | `CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN` |

Values are parsed as JSON (numbers, booleans, arrays and objects can all be passed, e.g. `CAPYBARA_EXTENSIONS='["a","b"]'`); a value that cannot be parsed is taken as a string. Environment variables take precedence **over** the config file / Nacos. Setting both `CAPYBARA_X` (scalar) and `CAPYBARA_X__Y` (nested) is a conflict: startup throws `ConfigError` naming both variables; an empty-string `CAPYBARA_CONFIG_SOURCE` is treated as unset.

**A whole-section JSON value and per-field variables cannot be mixed**: even if `CAPYBARA_X` carries a JSON object (e.g. `CAPYBARA_DB='{"url":"postgres://..."}'`), setting `CAPYBARA_X__Y` as well (e.g. `CAPYBARA_DB__POOL_MAX=5`) is likewise judged a conflict and startup fails; the two are not merged. Pick one style per section of config. Conflicts only consider parent/child paths: `CAPYBARA_DB__URL` and `CAPYBARA_DB__URL_EXTRA`, or `CAPYBARA_LOG` and `CAPYBARA_LOGGING__X`, do not conflict; ignored `CAPYBARA_CONFIG_*` / `CAPYBARA_NACOS_*` variables are removed first and take no part in conflict detection.

`CAPYBARA_CONFIG_*` and `CAPYBARA_NACOS_*` are the choices of the config source itself (`CAPYBARA_CONFIG_SOURCE=file|nacos`, `CAPYBARA_CONFIG_FILE`, `CAPYBARA_NACOS_SERVER` / `_NAMESPACE` / `_DATA_ID`, and the Nacos auth variables `_USERNAME` / `_PASSWORD` / `_ACCESS_TOKEN`) and are **not** treated as config options; do not give a new field a top-level name like `config` or `nacos` that would collide with those prefixes.

When Nacos auth is enabled, choose one of two: `CAPYBARA_NACOS_USERNAME` + `CAPYBARA_NACOS_PASSWORD` (at startup `POST /nacos/v1/auth/login` exchanges them for an accessToken, which is logged in again after 80% of `tokenTtl` has elapsed or when a request receives 403), or `CAPYBARA_NACOS_ACCESS_TOKEN` (used directly, no login). The token is sent as the `accessToken` query parameter on read and listen requests. A failed login fails startup, and the error message contains the server but not the password; setting both methods, or a username and password that are not paired, makes startup report `ConfigError`.

## Master key rotation

The kernel builds a keyring with `createKeyring(masterKey, masterKeyPrevious)`: new wrapping always uses `masterKey`, and `masterKeyPrevious` is only used to unwrap (and to verify tokens signed with keys derived from it). Two tables are sealed directly with a master key: `org_data_keys` (one data key per org, which encrypts that org's secrets) and `account_initial_passwords`. `capybara secrets rewrap` (kernel: `rewrapMasterKeys(config, …)` over `rewrapToCurrentMasterKey(handles, keyring)`, exported from `@capybara-hq/kernel`) first checks that the keyring holds every master key in use (failing before any write, naming ids only), then rewraps every org data key and every unexpired initial password still sealed with an old key, in batches per transaction; it is idempotent and prints counts, never a key. The operator runbook (zero-downtime order, rolling-restart caveats) is "Rotating the master key" in [docs/deploy/README.md](../../../docs/deploy/README.md#rotating-the-master-key). In short, the order must not be changed:

1. Every replica: `masterKey` unchanged, `masterKeyPrevious` = `[new key]`.
2. Every replica: `masterKey` = the new key, `masterKeyPrevious` = `[old key]`.
3. Only once no replica runs an older config, run `capybara secrets rewrap`.
4. Wait `auth.accessTokenTtlSeconds`, then remove the old key from `masterKeyPrevious`.
