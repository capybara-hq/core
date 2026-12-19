# Development: run from source

You need Node 24.15 or later in the Node 24 series, pnpm, Docker and openssl. The database must be PostgreSQL 16 or newer (Capybara runs split database roles; development and CI use 17).

```bash
pnpm install
docker compose -f docker/compose.dev.yaml up -d      # postgres:5432 + valkey:6379 + seaweedfs (S3 API 8333)

# split database roles (the only mode): create the owner, runtime and provisioner logins once
# with docker/db-roles.sql as the dev superuser (reruns only validate them)
{ printf "BEGIN;\nREVOKE CONNECT ON DATABASE postgres FROM PUBLIC;\nSELECT set_config('capybara.bootstrap_owner_password', 'owner', true), set_config('capybara.bootstrap_runtime_password', 'runtime', true), set_config('capybara.bootstrap_provisioner_password', 'provisioner', true);\n"
  cat docker/db-roles.sql; printf '\nCOMMIT;\n'; } |
  docker compose -f docker/compose.dev.yaml exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U capybara -d capybara

export CAPYBARA_DB__URL=postgres://capybara_runtime:runtime@localhost:5432/capybara
export CAPYBARA_DB__PROVISIONER_URL=postgres://capybara_provisioner:provisioner@localhost:5432/capybara
export CAPYBARA_REDIS__URL=redis://localhost:6379
export CAPYBARA_MASTER_KEY=$(openssl rand -base64 32)
export CAPYBARA_EXTENSION_PERMISSIONS__AUTO_APPROVE=true   # local trials only: auto-approve extension permissions (keep it off in production)

# migrate the kernel (as the owner) and extension schemas; the worker reconciles the extension logins
CAPYBARA_DB__MIGRATION_URL=postgres://capybara_owner:owner@localhost:5432/capybara pnpm capybara migrate

pnpm dev:kernel           # capybara start with readable logs, also written to /tmp/capybara-dev-kernel.log; listens on :8080 (change with CAPYBARA_HTTP__PORT)
```

The kernel starts only with the isolated extension tier configured: see
[Isolated extension host](#isolated-extension-host).

`pnpm dev:kernel` is `pnpm capybara start` with `CAPYBARA_LOG__FORMAT=pretty` and `FORCE_COLOR=1`,
its output copied with `tee` to `/tmp/capybara-dev-kernel.log` (colors in the terminal, none in the
file); extra
arguments go to `start` (`pnpm dev:kernel --role api`). `pnpm dev:web` likewise copies the web
app's output to `/tmp/capybara-dev-web.log`. Look there first when a local kernel misbehaves.
Without a terminal (containers) the kernel logs JSON; see "Logs" in
[docs/deploy/README.md](deploy/README.md) for the format, request ids and Loki.

The kernel is one NestJS application (`packages/kernel`): global infra modules (config, logging,
database with `@Transactional`, Redis, locks, cache, queues, schedules, throttling, health), one
module per domain, and the role modules `--role` selects (`api`: the HTTP API; `worker`: agent runs,
queue consumers and every periodic job; `gateway`: IM long connections and webhooks). Extensions
never see Nest, only the SDK `ctx`. Ctrl-C stops the kernel gracefully; a second Ctrl-C exits at
once. How to add a service, a route, a job or a test is in
[.agents/skills/writing-kernel-api](../.agents/skills/writing-kernel-api/SKILL.md), and
`pnpm check:kernel-conventions` (part of `pnpm check`) enforces the conventions.

Instead of exporting the variables in every shell, put them in a `.env` file at the repository root (copy [.env.example](../.env.example); `.env` is gitignored): every `capybara` command loads `.env` from its working directory first, and variables already set in the shell win. `--env-file <path>` loads another file, `--no-env-file` none. Any config key can go there as `CAPYBARA_<A>__<B>`, next to `CAPYBARA_CONFIG_SOURCE` / `CAPYBARA_CONFIG_FILE` / `CAPYBARA_NACOS_*` choosing where the rest of the config comes from ([docs/config.md](config.md)).

The platform installs the exact bootstrap pins in `packages/kernel/bootstrap.json`, including
`openai-compatible` and `object-store-s3`. The first start obtains these packages from
`packages.npmRegistry` and verifies their SHA-512 digests. For offline startup, put matching
tarballs in `./bootstrap/` or the directory configured by `CAPYBARA_BOOTSTRAP__DIR`.
Install additional trusted extensions through the official marketplace, which verifies the publisher
for each revision. Local third-party development requires the
[Linux extension supervisor and dedicated database identity](deploy/README.md#supervised-third-party-extensions).
`CAPYBARA_EXTENSIONS` accepts packed `.tgz` paths or file URLs for that tier.
`model-fake` is provided through the automated test harness.

Extension permissions: an extension loads only when its exact revision (version and package digest) has a live revision grant; extensions that depend on it are not loaded either. A new extension, or an upgrade that asks for a new or broadened permission, waits for a review. An upgrade that asks for the same or fewer permissions, with the same purposes and publisher, continues the earlier grant and loads directly. A required bootstrap or config-declared revision without a grant stops the kernel from starting: run `capybara bootstrap review` and approve the batch hash it prints. In production, don't enable `autoApprove`; instead the super admin reviews and approves in the web app on the plugin's Extension tab ("Admin → Plugins"), or uses the CLI (it connects to PG directly and runs the kernel migrations first). After approval, running replicas load the extension **without a restart** (the CLI writes to PG and notifies the replicas through Redis; if the notification fails, the next reconcile cycle picks it up):

```bash
pnpm capybara extensions review                    # list extensions pending approval, each review and the exact approve command
pnpm capybara extensions approve <name> --review-hash <hash>   # confirm in the terminal, then record the revision grant and an audit record; --yes skips the confirmation
```

Verify from another terminal with `curl localhost:8080/healthz`.

## Isolated extension host

The kernel needs the isolated extension tier (`extensionHost.isolation`) to start: object storage
(`object-store-s3`, a required bootstrap plugin) runs only isolated, and a replica without
isolation refuses its object store and does not start. There is no development switch around it.
`pnpm doctor:env` warns (`dev-isolation`) when neither the shell, `.env` nor
`CAPYBARA_CONFIG_FILE` sets it. Tests don't need it.

The isolated tier needs Linux with cgroup v2 and a second, dedicated Docker Engine the kernel
reaches through its restricted Engine API proxy. macOS cannot host it directly: run the dev kernel
inside a Linux VM that meets these requirements (on Apple Silicon, an arm64 Ubuntu guest, for
example in Parallels). The
[isolated extension development host setup](../tools/dev/isolation-vm/README.md) prepares such a
host (Ubuntu 24.04 and 26.04, arm64 and amd64): the dedicated Engine, the state filesystem, the
runtime image and the `CAPYBARA_EXTENSION_HOST__ISOLATION__*` settings, and it runs the source
kernel on TCP 18080. On macOS without Parallels, a colima VM runs the same script (steps in that
README, "colima on macOS"). Production hosts
in the RHEL 8 family use [docker/isolation-host](../docker/isolation-host/README.md); the keys are
in [docs/config.md](config.md) (`extensionHost.isolation.*`).

## Talk to an agent in the web app

Keep the PostgreSQL, Redis, and master-key environment variables from above. Start the kernel
and web app, then configure a model endpoint for the pinned `openai-compatible` provider in the
platform admin console. Use the endpoint's credentials if it requires them.

```bash
export CAPYBARA_HTTP__TRUST_PROXY=1          # trust this one proxy hop when the kernel is reached only through the web layer
export CAPYBARA_AUTH__COOKIE_SECURE=false    # local plain-http trial
pnpm capybara migrate
pnpm dev:kernel
```

In another terminal:

```bash
pnpm dev:web          # i.e. pnpm --filter @capybara-hq/web dev, started through apps/web/server.mjs, listens on :3000; output also in /tmp/capybara-dev-web.log
# set CAPYBARA_KERNEL_URL when the kernel isn't at http://localhost:8080; change the web port with PORT
# connected machines (capybara-device) reach the kernel through the web origin; web forwards
# /device/connect to CAPYBARA_KERNEL_URL (the dev kernel runs the gateway role too), nothing to set
```

Open <http://localhost:3000> and complete the setup wizard. Enable the configured model
provider for the org, create an agent with that model, and open a conversation.

- **The kernel behind the web layer needs `http.trustProxy: 1`** (`CAPYBARA_HTTP__TRUST_PROXY=1`): `server.mjs` drops forwarded headers forged by the client and rewrites `x-forwarded-for` to the real peer address before passing the request to the kernel; the kernel must trust that one hop to get the real client IP (login rate limiting counts per IP). The web layer must be started through `server.mjs` (`pnpm dev:web` / `pnpm --filter @capybara-hq/web start`); running `next dev` / `next start` directly skips this step.
- **Opening the dev web from another device** (a LAN address such as `http://192.168.3.52:3000`):
  `next dev` serves its scripts only to localhost, so the page renders without client JS. List the
  extra hosts in `CAPYBARA_WEB_DEV_ORIGINS` (comma-separated, e.g.
  `CAPYBARA_WEB_DEV_ORIGINS=192.168.3.52 pnpm dev:web`; it feeds Next's `allowedDevOrigins`, read at
  start, no effect on production builds). Without it the forms still work safely: every form posts
  (`web-ui-form-method`), and sign-in and setup are completed server side by the proxy
  (`apps/web/src/lib/form-post.ts`).
- **The dev web bundles with Turbopack**: each route compiles on its first visit, in well under a
  second for most pages. `CAPYBARA_WEB_WEBPACK=1 pnpm dev:web` falls back to webpack (slower first
  visits, several seconds per route) if Turbopack's HMR misbehaves again, such as the login page
  reloading on hash mismatches that once moved dev to webpack (#318).
- When the kernel is also exposed directly, don't use a hop count; use a list of trusted proxy addresses instead (such as `CAPYBARA_HTTP__TRUST_PROXY='["10.0.0.0/8"]'`), see [docs/config.md](config.md).

Next you can invite members (`POST /api/v1/orgs/:orgId/invitations`) and manage members by role (`/api/v1/orgs/:orgId/members`); for how to write kernel APIs, see [.agents/skills/writing-kernel-api](../.agents/skills/writing-kernel-api/SKILL.md).

When you're done: `docker compose -f docker/compose.dev.yaml down` (add `-v` to also remove the data volumes).

## Docker devices

The dev kernel installs `device-docker` from the bootstrap pins, but it stays pending configuration
(the admin console reports the missing Docker proxy endpoint) until it has an endpoint. Locally it
reaches your Docker Engine through the socket proxy and the device-engine guard of
`docker/compose.dev.yaml` (profile `sandbox`). The proxy publishes `127.0.0.1:2375` for local
development only, and the guard, the only container that mounts `docker.sock`, needs a kernel image
that carries it (`docker/test/kernel-image.sh` builds `capybara-api:test`, the default):

```bash
# docker/.env, read by compose for the guard's values
CAPYBARA_DEPLOYMENT_ID=<a UUID>
CAPYBARA_DEVICE_ENGINE_CALLER_SECRET_FILE=<a file holding openssl rand -base64 32, no newline,
  readable by uid 10003: the guard is read-only and bind-mounts it>
CAPYBARA_DOCKER_GID=<stat -c %g /var/run/docker.sock>
```

```bash
docker compose -p capybara-dev -f docker/compose.dev.yaml --profile sandbox up -d sandbox-proxy
```

**Docker Desktop cannot run the guard.** It refuses a Docker socket owned by gid 0, and inside
Docker Desktop's VM the socket is `root:root`. Use a Linux Docker Engine (`root:docker`) for Docker
devices, or local devices on Docker Desktop.

Then give the kernel the same values (`deployment.id`, `sandbox.engineGuard.callerSecret`,
`sandbox.dockerEngine.url` `http://127.0.0.1:2375`) and the plugin its endpoint and the `runc`
runtime (Docker Desktop has no gVisor, the plugin's default `runsc`), either in **Admin → Plugins →
device-docker → Extension** or in `.env` before `pnpm dev:kernel`, the same way Compose sets them:

```dotenv
CAPYBARA_DEPLOYMENT__ID=<the same UUID>
CAPYBARA_SANDBOX__ENGINE_GUARD__CALLER_SECRET=<the secret in that file>
CAPYBARA_SANDBOX__DOCKER_ENGINE__URL=http://127.0.0.1:2375
CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__ENDPOINT=tcp://127.0.0.1:2375
CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__RUNTIME=runc
```

Values from the environment show read-only in the admin console. An org admin then switches
device-docker on for the org in **Plugins**. The plugin pulls the sandbox and egress images from
ghcr.io on the first device; `--profile sandbox-build` builds them locally instead (then set
`CAPYBARA_SANDBOX__IMAGE` and the plugin's `egressProxyImage`). The proxy restarts with Docker;
stop it with `docker compose -p capybara-dev -f docker/compose.dev.yaml --profile sandbox stop
sandbox-proxy device-engine-guard`. More in [docs/guide/sandbox.md](guide/sandbox.md#docker).

## Public network cutover for devices without an owner

Migration 0286 and the new kernel, workers, gateway, CLI and web app ship together.
Use an offline window even for a populated development database. Start with the
[policy model](guide/sandbox.md#sandbox-networks-org-settings). For a fresh database,
use normal startup with the current configuration.

1. Freeze configuration and admissions. Record the release, config sources, active
   permission fingerprint and affected organizations. Prepare **separate offline
   copies** of the new inputs. Leave live files and watched configuration unchanged.
   In the copies, remove the retired network
   default and ceiling, sandbox egress and host lists, and administrative outside
   and project reach keys from **every** source, including environment overrides,
   files and Nacos. A higher-priority setting cannot hide an invalid lower one.
   Review the intended `devices.network.mode` and `devices.network.hosts` together.
2. Resolve pending public list approvals that could still change a device.
   Block new work, drain old jobs and in-flight writes, and verify that work with
   broader access has stopped, including background commands, services and external
   instances. Stop all old replicas, CLI writers and watchers and disable their
   restart. Record the process, queue, transaction and stop evidence. If any old
   writer or wider running work remains unaccounted for, stop here.
3. Switch shared sources to the reviewed inputs only after confirming the old
   watchers and writers cannot restart. Run the core migrator once. For a populated
   v3 deployment, verify the
   `permission_config_stage` row against the active `permission_config_publication`.
   Record the matching `previous_hash` and the verified v4 `baseline_hash`.
   Check that profiles survived and the database network baseline is an empty
   allowlist. The organization gets an explicit empty list if its old
   `deviceNetwork` key existed (even JSON null), or if any device, including a
   deleted one, had a non-NULL `network_mode` (even `open`) or `network_hosts`
   distinct from `[]`. Other organizations follow the platform. Run bootstrap
   separately under the same fence after checking the migration.
4. Keep admissions closed while starting the new code. Startup publishes the staged
   baseline and its obligations in one transaction before evaluating the configured
   candidate. If the stage remains valid after an interruption, retry with the new
   code. If already committed, verify the active v4 fingerprint and absence of the
   stage. Never restart the old binary, rescan dropped columns or reset the settings.
   A corrupt projection or missing publication with existing authority requires
   investigation under the fence. Do not reseed or replace a digest. For a verified
   v4 mismatch, align sources or deliberately [activate the intended configuration](deploy/upgrade.md#permission-configuration-rollout)
   against the current active hash.
5. Before reopening, record the final fingerprint on every replica, the affected
   epochs and durable outbox obligations, and the worker acknowledgements and
   installed policies that prove convergence. Keep unresolved devices isolated.
   Preserve independent owner, private destination and Browser port decisions.
   This procedure does not remove dated directory records or authorize a device reset.

## Checks

```bash
pnpm lint && pnpm typecheck && pnpm check && pnpm test   # tests need Docker (Testcontainers)
```

For the contribution workflow see [CONTRIBUTING.md](../CONTRIBUTING.md); for the repository guide coding agents read, [AGENTS.md](../AGENTS.md).

## Logs and tracing

- Dev logs: `pnpm dev:kernel` and `pnpm dev:web` copy their output to `/tmp/capybara-dev-kernel.log`
  and `/tmp/capybara-dev-web.log` (pretty, colors in the terminal only). A kernel record is
  `[<local time>] LEVEL: [pid=…] - [traceId=…] [reqId=…] [queue=…] [jobId=…] [runId=…] [context=…]
  [plugin=…] msg` (each bracket only when present; `context` is the class that logged) with the other
  fields as indented `key: value` lines below. When a dev kernel or the web app misbehaves, read those
  first (`tail -n 200`, `grep reqId=<id>`, `grep context=<Class>`) before guessing.
- The kernel logger is pino (`packages/kernel/src/log.ts`): records are `{ level, time, role, msg,
  ...fields }`, redacted before any output; `log.format` picks pretty or JSON (auto: pretty on a
  TTY), `log.loki.url` also pushes to Loki. A provider's injected `KERNEL_LOGGER` is a child with
  `context` = its class name (transient; outside an injection use `KERNEL_ROOT_LOGGER`); Nest's own
  lines (route mapping at startup) are at info with Nest's context. Request records carry `reqId` (echoed in
  `x-request-id`), queue jobs `queue` / `jobId` / `runId` (`log-context.ts`); a new `@Processor`
  runs each job in `runJob` (`infra/queue/run-job.ts`: a fresh async context plus `withJobContext`).
- Tracing is OpenTelemetry, on only when `OTEL_EXPORTER_OTLP_ENDPOINT` (or `..._TRACES_ENDPOINT`) is
  set: `apps/capybara/src/main.ts` starts it (`tracing.ts`) for `capybara start` before the kernel
  is imported, and imports no OpenTelemetry module otherwise (`apps/capybara/test/tracing.test.ts`).
  Records logged inside a span carry `traceId` / `spanId`.
