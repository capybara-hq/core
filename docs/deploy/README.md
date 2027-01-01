# Deploying Capybara

This guide covers a production deployment: what Capybara needs, the Docker Compose setup in
`docker/compose.yaml`, the process roles and how to scale them, IM channel inbound modes, the optional
sandbox, and brief notes for Kubernetes. Upgrades are in [upgrade.md](upgrade.md). The maintainer
release runbook is in [release.md](release.md). Every configuration key is listed in
[docs/config.md](../config.md).

> **0.x:** while Capybara is on 0.x, the plugin SDK (`@capybara-hq/plugin-sdk`) and the kernel HTTP
> API may change in breaking ways between minor versions. The release notes describe each breaking
> change and how to migrate.

## Requirements

| Component | Version | Notes |
|---|---|---|
| PostgreSQL | **16 or newer** | Capybara runs split database roles: the owner, runtime and `capybara_provisioner` logins and a dedicated login per extension. The provisioner needs PostgreSQL 16: from 16 on, its `CREATEROLE` reaches only the roles it administers. `db-roles.sql`, `capybara migrate`, `init` and serving startup refuse older servers (`Split database roles need PostgreSQL 16 or newer`). Every database of the cluster must be closed to PUBLIC `CONNECT`, with one Capybara database per cluster ([the cluster rule](#prepare-separate-postgresql-logins)). The compose files and the test containers use 17 with pgvector (`pgvector/pgvector:1.0.0-pg17`, pinned by digest); the web e2e setup and the kernel image smoke test (`docker/test/kernel-image.sh`) deliberately run plain `postgres:17` to cover the fallback without pgvector. |
| pgvector | recommended, not required | Migration 0123 runs `CREATE EXTENSION IF NOT EXISTS vector SCHEMA public` when the server offers the extension and none is installed yet. Without it (not offered, or CREATE EXTENSION refused because the migrating role may not create extensions or a managed server's allow-list refuses it: a notice, the migration still succeeds) plugins fall back: the memory plugin stores embeddings as `real[]` and computes similarity in the plugin instead of with `<=>`. On a managed PostgreSQL, enable pgvector before the first `capybara migrate`, or have a DBA run `CREATE EXTENSION vector SCHEMA public` later; an extension installed in another schema is not visible to plugin schemas and counts as absent. |
| Valkey or Redis | 7 or newer | Queues (BullMQ), leases, rate limits, caches. Turn on persistence (AOF) so queued jobs survive a restart. The compose file uses Valkey 8 with `--appendonly yes`. |
| S3-compatible object storage | any | Used by the `object-store-s3` extension (a bootstrap plugin, installed by `init`) for attachments, artifacts, skills and extension packages installed through the admin console. AWS S3, MinIO, Ceph, SeaweedFS and S3-compatible services such as Alibaba OSS or Volcengine TOS work. Without it, the kernel starts, but features that need storage answer `storage.unavailable` (503). |

Images: `ghcr.io/capybara-hq/capybara-api`, `capybara-worker`, `capybara-gateway` and `capybara-web`
(linux/amd64 and linux/arm64). The kernel images run as the non-root user `capybara` (uid 10001).

## Docker Compose

`docker/compose.yaml` runs a complete deployment on one Docker host: PostgreSQL 17, Valkey 8,
SeaweedFS (S3), a one-shot `init` container, the three kernel roles and the web app. You need Docker
Compose v2.23 or newer (the file uses inline `configs: content:`).

### First start

You need only `docker/compose.yaml`, `docker/db-roles.sql` and `docker/sandbox-proxy/haproxy.cfg`
(beside it, in the same layout) and `docker/.env.example` from the repository. The default deployment includes conversation sandbox support and needs the
host Docker socket at `/var/run/docker.sock`. See [Conversation sandboxes](#conversation-sandboxes)
for offline builds and deployments without a Docker socket.

```bash
git clone https://github.com/capybara-hq/core.git
cd core/docker
```

Create `.env` from `.env.example` with the eleven required values generated. Run this in the shell
on the Docker host (do not paste it into `.env`: compose does not run `$(...)`):

```bash
umask 077
grep -vE '^(POSTGRES_PASSWORD|CAPYBARA_DB_(OWNER|RUNTIME|PROVISIONER)_PASSWORD|CAPYBARA_MASTER_KEY|CAPYBARA_S3_ACCESS_KEY|CAPYBARA_S3_SECRET_KEY|CAPYBARA_SETUP_TOKEN|CAPYBARA_DEPLOYMENT_ID|CAPYBARA_DEVICE_ENGINE_CALLER_SECRET|CAPYBARA_DOCKER_GID)=' \
  .env.example > .env
{
  echo "CAPYBARA_DEPLOYMENT_ID=$(openssl rand -hex 16 | sed -E 's/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/\1-\2-4\3-a\4-\5/')"
  echo "CAPYBARA_DEVICE_ENGINE_CALLER_SECRET=$(openssl rand -base64 32)"
  echo "CAPYBARA_DOCKER_GID=$(stat -c %g /var/run/docker.sock 2>/dev/null || stat -L -f %g /var/run/docker.sock)"
  echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
  echo "CAPYBARA_DB_OWNER_PASSWORD=$(openssl rand -hex 24)"
  echo "CAPYBARA_DB_RUNTIME_PASSWORD=$(openssl rand -hex 24)"
  echo "CAPYBARA_DB_PROVISIONER_PASSWORD=$(openssl rand -hex 24)"
  echo "CAPYBARA_MASTER_KEY=$(openssl rand -base64 32)"
  echo "CAPYBARA_S3_ACCESS_KEY=$(openssl rand -hex 24)"
  echo "CAPYBARA_S3_SECRET_KEY=$(openssl rand -hex 24)"
  echo "CAPYBARA_SETUP_TOKEN=$(openssl rand -hex 16)"
} >> .env
mkdir -p secrets   # the guard's copy of the caller secret: a file only uid 10003 reads
grep '^CAPYBARA_DEVICE_ENGINE_CALLER_SECRET=' .env | cut -d= -f2- | tr -d '\n' \
  > secrets/device_engine_caller_secret
sudo chown 10003:10003 secrets/device_engine_caller_secret
sudo chmod 0400 secrets/device_engine_caller_secret
```

Keep `.env` at mode 0600. Compose copies five values into the container writable layer at
creation. The master key goes to `/run/secrets/master_key` in init, api, worker and gateway.
The caller secret goes to `/run/secrets/kernel_caller_secret` in api, worker and gateway.
Only api receives the setup token at `/run/secrets/setup_token`.
Init, api, worker and gateway receive the S3 credentials in `/run/secrets/s3_access_key` and
`/run/secrets/s3_secret_key`. Each file has mode 0400 and belongs to the service user
(uid and gid 10001, or 0 for init). The web container gets none of them. No extra host file
is needed for these copies. Protect access to the Docker daemon and its storage, including
stopped containers and exports.

**Treat both `.env` and rendered Compose output as operator secrets.** S3 keys stay out of
the kernel containers' environment and `docker inspect`. SeaweedFS needs the same keys to
authenticate clients, so `docker compose config` includes them in `configs.seaweedfs-s3.content`
and the `seaweedfs-s3` container reads them from `/etc/seaweedfs/s3.json`. Database URLs remain
visible through `docker inspect`. Compose builds them from passwords and init checks them
before migration.

What the values are:

- `POSTGRES_PASSWORD`: the bundled PostgreSQL superuser's; letters and digits only, because it goes
  into a URL. Only `db-roles` and `init`'s one-shot conversion use the superuser.
- `CAPYBARA_DB_OWNER_PASSWORD`, `CAPYBARA_DB_RUNTIME_PASSWORD`, `CAPYBARA_DB_PROVISIONER_PASSWORD`:
  the database logins the first `up` creates (hex, because they go into URLs): the schema owner
  `init` migrates as, the login `api`, `worker` and `gateway` serve as, and the provisioner that
  creates each extension's own login. Compose runs split roles with row level security enforced
  ([Prepare separate PostgreSQL logins](#prepare-separate-postgresql-logins)).
- `CAPYBARA_MASTER_KEY`: encrypts stored secrets; back it up.
- `CAPYBARA_S3_ACCESS_KEY` / `CAPYBARA_S3_SECRET_KEY`: hex only, because they are embedded in
  SeaweedFS's JSON config.
- `CAPYBARA_SETUP_TOKEN`: the web setup page asks for it.
- `CAPYBARA_DEPLOYMENT_ID`: this deployment's identity (a UUID), generated once and never changed.
  The kernel reads it as `deployment.id`, `device-engine-guard` reports it in every attest, and
  the Docker device route refuses on a mismatch.
- `CAPYBARA_DEVICE_ENGINE_CALLER_SECRET`: 32 random bytes, base64. The kernel roles prove it to
  `device-engine-guard` before every attest (`sandbox.engineGuard.callerSecret`). The guard reads
  the same value from `secrets/device_engine_caller_secret` beside `compose.yaml` (or the file
  `CAPYBARA_DEVICE_ENGINE_CALLER_SECRET_FILE` names), never from its environment, which
  `docker inspect` would show. The guard is read-only, so Compose bind-mounts that file as it is:
  keep it 0400 and owned by uid 10003, as the commands above leave it.
- `CAPYBARA_DOCKER_GID`: the group that owns `/var/run/docker.sock`. The guard joins it and refuses
  a socket owned by gid 0, so Docker Desktop's `root:root` socket does not work; a Linux host's
  `root:docker` does. See [Conversation sandboxes](#conversation-sandboxes).

To fill `.env` by hand instead, run each `openssl` command above and paste its **output** after the
`=` of the matching line.

Without `CAPYBARA_MASTER_KEY`, encrypted secrets (extension, connector and channel credentials) can't be
read. Keep a copy somewhere safe. To rotate it, see
[Rotating the master key](#rotating-the-master-key).

Then start:

```bash
docker compose up -d
docker compose ps -a     # db-roles, createbuckets and init exit 0; the other services stay running
```

Open `http://localhost:3000` (`CAPYBARA_WEB_PORT` changes the port).

### The first super admin

There are two ways to create the first super admin:

- **Web setup page (default).** With no password file, `init` only migrates, runs the bootstrap step
  (see [Extensions](#extensions)) and prints
  `init: no admin password file ...`. The web app opens on the setup page, which creates the
  super admin and, optionally, the first organization. It asks for the setup token:
  `CAPYBARA_SETUP_TOKEN` from `.env`, which compose passes to `api` as `auth.setupToken`. Without the
  right token, setup is refused (403 `setup.token_invalid`), so whoever reaches the port first can't
  take the deployment over. Compose requires a nonempty setup token even after setup.
- **Password file.** `init` creates the admin before anything is reachable, so the setup page is
  already closed and the setup token is moot:

  ```bash
  mkdir -p secrets && openssl rand -base64 18 > secrets/admin_password
  chmod 600 secrets/admin_password
  # in .env:
  CAPYBARA_INIT_ADMIN_PASSWORD_FILE=./secrets/admin_password
  CAPYBARA_INIT_ADMIN_LOGIN=admin            # default admin
  CAPYBARA_INIT_ADMIN_NAME=Administrator     # default Administrator
  ```

  On every `up`, `init` runs `capybara migrate`, `capybara bootstrap`, then
  `capybara admin create --if-none --password-file /run/secrets/admin_password`. That creates the admin
  once and logs `super admin already exists; skipped` on later starts. Relative paths are relative
  to `compose.yaml`. `init` runs as root, so mode 600 is fine.

  - **After the first start**, change the password in the web app and overwrite the file
    (`echo unused > secrets/admin_password`). Once an admin exists, `init` skips without reading the
    file.
  - **Don't just delete the file** while the variable is set: the existing `init` container still
    mounts it and won't start. To remove it, unset the variable, delete the file and run
    `docker compose up -d --force-recreate --no-deps init`.
  - **Setting the variable after the first start** also needs
    `docker compose up -d --force-recreate --no-deps init`. Compose doesn't recreate `init` when only
    the secret's file changes.
  - When the variable is unset, compose mounts `/dev/null` in its place, and `init` treats that as "no
    file". `/dev/null` doesn't exist on Windows hosts, so there you must always set
    `CAPYBARA_INIT_ADMIN_PASSWORD_FILE`.
  - If the login is already taken by an account that isn't an active super admin,
    `admin create --if-none` fails (`account.login_taken`) instead of skipping. Choose another login.

A failing `init` (for example PostgreSQL older than 15, a bootstrap package that can't be downloaded,
or one that doesn't match its pin) keeps `api`, `worker` and `gateway` from
starting. Read its output with `docker compose logs init`. When upgrading a running deployment, run
`docker compose run --rm init` before `docker compose up -d`, so a failing `init` doesn't take the
serving containers down ([upgrade.md](upgrade.md#docker-compose)).

### Services, ports and networks

| Service | Image | Role |
|---|---|---|
| `postgres` | `pgvector/pgvector:1.0.0-pg17` | Database: PostgreSQL 17 with pgvector (volume `pgdata`) |
| `valkey` | `valkey/valkey:8.1.13` | Queues and coordination, AOF on (volume `valkeydata`) |
| `seaweedfs` | `chrislusf/seaweedfs` | SeaweedFS master, volume server and filer (volume `seaweedfsdata`) |
| `seaweedfs-s3` | `chrislusf/seaweedfs` | The S3 gateway (signed requests only) |
| `createbuckets` | `chrislusf/seaweedfs` | One-shot: creates the bucket `capybara` |
| `db-roles` | `pgvector/pgvector:1.0.0-pg17` | One-shot on every `up`, before `init`: `db-roles.sql` as the bundled superuser (creates the database logins once, then validates them; closes the `postgres` database to PUBLIC) |
| `init` | `capybara-api` | One-shot on every `up`: migrate as `capybara_owner`, bootstrap (once per manifest; needs PostgreSQL and Redis), reconcile the extension logins, then create the admin if the password file is set |
| `api` | `capybara-api` | HTTP API (`CAPYBARA_ROLES=api`) |
| `worker` | `capybara-worker` | Agent runs, queues, maintenance jobs (`CAPYBARA_ROLES=worker`) |
| `gateway` | `capybara-gateway` | IM long connections and channel webhooks (`CAPYBARA_ROLES=gateway`) |
| `web` | `capybara-web` | The web app; proxies `/api/*` to `api`, object storage (see below) and connected machines' WebSocket (`/device/connect`) to `gateway` |

- **Third-party images are pinned by version and digest** (`image: <name>:<version>@sha256:…`), so
  `docker compose pull` never swaps the database, Valkey, SeaweedFS or HAProxy under a deployment.
  Moving one is a reviewed change: `docker/compose.yaml`, `docker/compose.dev.yaml`, the test
  images in `packages/testing/src/containers.ts` (`TEST_PG_IMAGE`, `TEST_VALKEY_IMAGE`,
  `TEST_S3_IMAGE`) and the image smoke scripts in `docker/test/` change together.
- **Only `web` publishes a port**: `${CAPYBARA_WEB_BIND:-0.0.0.0}:${CAPYBARA_WEB_PORT:-3000}:3000`.
  Never publish `api` or `worker`. `api` trusts exactly one proxy hop (`CAPYBARA_HTTP__TRUST_PROXY=1`),
  which is `web`. If clients could reach `api` directly, they could forge `X-Forwarded-For` and get
  around the per-IP login rate limit.
- **Networks:**
  - `frontend` holds only `web` and `api`.
  - `objectstore` holds only `web` and `seaweedfs-s3`.
  - `devices` holds only `web` and `gateway`: `web` forwards connected machines' WebSocket upgrades
    on `/device/connect` there (`CAPYBARA_WEB_GATEWAY_URL=http://gateway:8080`).
  - `sandbox` is internal (no route out) and holds only the kernel roles (`api`, `worker`,
    `gateway`) and `sandbox-proxy`.
  - Everything else is on the backend network (`default`), which `api`, `gateway` and `seaweedfs-s3`
    also join.

  So `web` reaches only `api:8080`, `seaweedfs-s3:8333` and `gateway:8080` (used only for
  `/device/connect`). It never reaches PostgreSQL, Valkey, the SeaweedFS filer / master / volume
  server or `worker`. The S3 gateway's gRPC port (18333)
  can't be turned off in SeaweedFS 4.48, so it stays reachable on the `objectstore` network. The
  Iceberg and Lance servers are turned off.
- **Shutdown:** the kernel services and `web` run with `init: true`, so signals reach node. The kernel
  services have `stop_grace_period: 40s`, which is longer than the kernel's drain
  (`extensionHost.drainSeconds`, default 30, maximum 600). Revision replacement gets the configured grace.
  On process shutdown isolated calls and streams get the smaller of that grace and the
  remaining 30-second stop budget minus 2 seconds for cleanup. The kernel logs any reduction.
  To allow a longer drain, also increase Compose `stop_grace_period` or Kubernetes
  `terminationGracePeriodSeconds`. Neither setting extends the kernel's 30-second hard limit.
- **Rolling upgrades** add a replica before stopping its predecessor. The new replica waits for
  recent demand and enabled policy groups to warm before listening. A bounded warm-up failure
  logs `Isolated startup prewarm degraded` with counts and a reason. Cold policy calls can
  then fail closed until ordinary demand or lane sizing restores capacity.
- **Isolated extension upgrades** require an upgraded writer and compatible replicas. Finish
  rolling out the kernel before changing an enabled isolated install. Each replica must fit
  both revisions at once. Reserve at least one free serving lane for the replacement alongside
  the old lane, and more if the replacement has multiple warm targets. For a busy plugin,
  raise `extensionHost.capacity.servingLanes` or wait for load to drop and idle lanes to
  retire before retrying. The early check covers this plugin only. Other plugins share
  node memory and engine launch limits, so a launch can still wait or time out.
  See [Upgrade capacity](upgrade.md#upgrade-capacity). If the target
  needs review, approve that exact revision and retry the upgrade. Approval alone leaves the current version in service.
  Each replica prepares the replacement before the writer publishes it. Preparation allows
  only additive migrations, even if a destructive change carries a waiver. An aborted attempt
  can leave those additive schema changes in place. The writer waits up to 120 seconds including
  a final freeze of at most 5 seconds. Check the writer logs for missing protocol support,
  failing isolation or unconfigured replicas. Resolve the blocker and retry after a timeout.
  The old version stays installed on abort. After publication, use a new upgrade attempt to
  return to an earlier version.
  An active chain of policy hooks in one plugin must finish on the old version within the
  freeze budget. If it takes too long, the upgrade aborts. New chains wait under their own
  hook deadlines and can deny the protected action on timeout, even if the upgrade aborts.
  For long chains, [retry during quieter traffic](upgrade.md#policy-hooks-during-an-isolated-upgrade).
  With the standard preset, each replica holds up to 6 policy checks at the freeze gate
  and queues another `extensionHost.capacity.maxQueuedPerOrg` (256 by default) per org
  and isolated extension. A backlog above `maxQueuedPerOrg + 6` produces immediate
  `release_queue_full` denials. Raise `maxQueuedPerOrg` before upgrading if peak traffic
  can exceed this limit during the 5-second freeze.
  While both revisions overlap, index builds are allowed only on tables created in the
  same pending batch. Defer indexes on existing tables until after the switch.
  Publication limits lock waits and individual statements to the remaining freeze budget.
  On PostgreSQL 17 and later the writer also sets a local `transaction_timeout`. The kernel
  and Compose leave the session default at zero. A nonzero role, session or server setting
  starts the timer at transaction start. Changing the setting mid-transaction cannot shorten
  a running timer. Expiry terminates the session and the pool discards the connection.
  PostgreSQL 16 has only the lock and statement limits plus the final expiry check.
- **Extension packages:** each kernel container unpacks installed extensions into its own anonymous volume
  (`/var/lib/capybara/plugins`, declared by the image). It's a cache rebuilt from PostgreSQL and
  object storage, so it isn't shared between containers (the same rule as on Kubernetes below), and
  `docker compose down -v` may delete it.
- **Scaling workers:** `docker compose up -d --scale worker=N`.
- **Scaling gateways:** `docker compose up -d --scale gateway=2` (or more) for IM long connections;
  the replicas share the connections (see [Roles and scaling](#roles-and-scaling)). This works while
  the gateway's webhook port is unpublished. A fixed mapping such as `127.0.0.1:8081:8080` can't be
  bound twice, so with webhooks and several gateways publish a port range instead
  (`"127.0.0.1:8081-8082:8080"`, one host port per replica) and let the HTTPS proxy balance across
  those ports, or put a load balancer service inside compose in front of the gateways.
  A browser's live view of a device reaches whichever gateway the web tier picked and hops once to
  the gateway holding the device's machine, at that replica's `gateway.internalUrl`
  (`CAPYBARA_GATEWAY__INTERNAL_URL`, default `http://<hostname>:<http.port>`). The hop is
  authenticated (an HMAC under the master key) but plain http by default, so its frames (the
  device's screen and the viewer's input) cross the network unencrypted: keep the gateways on a
  private network, as compose does, or give each an https origin.
- **Private local session reads:** the API connects directly to the gateway replica at its
  advertised internal origin. Keep `/internal/local-session-read` off public ingress.
  The two roles must share the deployment keyring, have synchronized clocks and be on a
  low-latency private network (the hop rejects timestamp differences over 100 ms).
  A blocked connection or lease change makes that read unavailable. With the Helm chart's
  network policy enabled, the default gateway ingress excludes API pods. To enable this path,
  include only the deployment's API pods as additional peers in
  `networkPolicy.gateway.ingressFrom` and allow matching egress on TCP 8080 if restricted.
- **Image source:** `CAPYBARA_VERSION` picks the tag. Its default is the version the compose file
  belongs to: every release tags its commit `v<version>`, and the compose file at that tag defaults
  to that version's images. When `CAPYBARA_IMAGE_PREFIX` is
  unset, images come from `ghcr.io/capybara-hq/`. Set it to empty to use local tags. To build the
  images from a checkout, use `docker/compose.build.yaml`:

  ```bash
  docker compose -f compose.yaml -f compose.build.yaml build
  docker compose -f compose.yaml -f compose.build.yaml up -d   # with CAPYBARA_IMAGE_PREFIX= in .env
  ```

### HTTPS, the public URL and cookies

- **HTTPS or localhost.** Session cookies carry the `Secure` attribute, so browsers keep them only over
  HTTPS or on `http://localhost`. Over plain http on any other host name (an IP address, a LAN name),
  sign-in seems to succeed and then drops you back at the login page. In that case the login page
  tells people to use the HTTPS address or contact their administrator, the admin console's
  deployment settings page shows these details to super admins, and the kernel logs a warning at
  start when `CAPYBARA_PUBLIC_URL` is plain http while cookies are Secure. Serve `web` over HTTPS. For a short trial only,
  set `CAPYBARA_COOKIE_SECURE=false` in `.env`; compose passes it on as
  `CAPYBARA_AUTH__COOKIE_SECURE`. Also set `CAPYBARA_PUBLIC_URL` to the address you open (for example
  `http://192.168.1.20:3000`): presigned attachment URLs point at it, and at the `localhost` default
  uploads and downloads from other machines fail with a network error.
- **`CAPYBARA_PUBLIC_URL` must be the exact origin browsers open** (scheme, host and any port), for
  example `https://capybara.example.com`. It sets the kernel's `http.publicUrl`, which is used for
  OAuth redirects, sign-in callbacks and links in IM cards. It also sets the object-store extension's
  `publicEndpoint` and the web object-storage proxy's public host. The default is
  `http://localhost:<CAPYBARA_WEB_PORT>`.
- **Never serve the kernel's extension routes on the app origin.** `web` forwards only `/api/*` and
  the sandboxed `/plugin-ui/*` to the kernel; extension routes (`/plugins/<name>/…` on the kernel)
  must stay on the kernel's own address, never on the origin browsers sign in to (a proxy rule
  sending the app origin's `/plugins/` to the kernel is wrong: `/plugins` there is the web app's
  own pages). The kernel sandboxes the HTML its extension routes return outside `/ui/` (a
  content security policy `sandbox` without `allow-same-origin`) as a second line of defence;
  embed pages (`/ui/`) are sandboxed by the `/plugin-ui` proxy.
- **A TLS proxy on the same host:** set `CAPYBARA_WEB_BIND=127.0.0.1`, so plain http isn't exposed on
  other interfaces, and point the proxy at `127.0.0.1:3000`.
- **The proxy must forward the original `Host`** (nginx: `proxy_set_header Host $host;`). `web`'s
  pages allow scripts only from that host (their content security policy), so a rewritten `Host`
  leaves the pages without their scripts. `web` drops `X-Forwarded-Host` like every forwarding
  header, so it can't stand in for `Host` here.
- Compose also passes `CAPYBARA_PUBLIC_URL` to `web` as `CAPYBARA_HTTP__PUBLIC_URL`. Preserve
  the public Host including any nonstandard port. WebKit needs this exact origin in the plugin
  panel connection policy. If the host or scheme differs, the policy falls back to `'self'`.
- **`CAPYBARA_WEB_TRUST_PROXY`** behind a TLS proxy or load balancer: without it, every client looks
  like the proxy's address and all clients share one login rate limit, and `web` takes every request
  for plain http. With it, `web` also keeps the trusted proxy's `X-Forwarded-Proto` (nginx:
  `proxy_set_header X-Forwarded-Proto $scheme;`), so its own cookies get `Secure` and the server
  reads the https name of the brand cookie (`__Host-cb-brand`). A proxy that receives plain http
  from an outer TLS terminator must pass `https` on (`proxy_set_header X-Forwarded-Proto https;`
  or `$http_x_forwarded_proto`), not its own `$scheme`. Without a trusted `https`, the server
  takes the site for plain http and reads the plain `cb-brand`, which a sibling subdomain can set.
  - **A proxy on the same host:** set `CAPYBARA_WEB_BIND=127.0.0.1` and
    `CAPYBARA_WEB_TRUST_PROXY=1` (one hop). Only the local proxy can reach the port, so nobody can
    send `web` a forged `X-Forwarded-For`. This doesn't depend on Docker's network addresses.
  - **A proxy or load balancer elsewhere:** list its addresses or CIDRs (e.g. `10.0.0.0/8`), and
    firewall `web`'s port to it. A hop count is safe only when clients can't reach `web` directly:
    otherwise a client could send its own `X-Forwarded-For` and `web` would trust it.
  - **Addresses as `web` sees them:** a proxy on the Docker host connects from the bridge gateway of
    the network that carries `web`'s published port, which is `frontend`, never `default` (`web` isn't
    on it; the gateway's address on `default` is what the `gateway` service sees). Find it with
    `docker network inspect capybara_frontend --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'`.
  - The grammar is the kernel's `http.trustProxy` one: comma-separated or a JSON array, dotted
    netmasks (`10.0.0.0/255.0.0.0`) and the names `loopback`, `linklocal` and `uniquelocal`. Unlike
    the kernel, `true` and `false` aren't accepted (use `0`).
  - It is unset or `0` by default, which trusts nothing. A range that trusts every address, such as
    `0.0.0.0/0`, is refused, and any malformed value stops `web` at startup.
- **`CAPYBARA_WEB_SHUTDOWN_GRACE_MS`** (default 5000) is how long in-flight requests, including SSE
  streams, may run after SIGTERM before `web` exits. To raise it, add it to the `web` service's
  environment in a `compose.override.yaml` (below) and keep it below the service's stop grace period
  (compose's default is 10 s).
- **`CAPYBARA_WEB_KEEP_ALIVE_TIMEOUT_MS`** (default 65000) is how long `web` keeps an idle keep-alive
  connection open. Keep it above the idle timeout of the proxy or load balancer in front (AWS ALB and
  many nginx setups use 60 s); otherwise `web` can close a connection just as the proxy reuses it,
  and that request fails with a 502.
- **The account invalidation stream** (`GET /api/v1/orgs/:orgId/me/stream`) is one more long-lived
  SSE connection per browser per org, beside the conversation and UI streams. Each account may hold
  at most `runtime.meStreamMaxPerAccount` (default 8, hot reload,
  `CAPYBARA_RUNTIME__ME_STREAM_MAX_PER_ACCOUNT`) of them **per replica**: the count is local to the
  `api` process that holds the connections, so with several replicas an account can hold up to that
  many on each. A new stream over the limit closes that account's oldest stream on the same replica
  (`event: closed`, reason `superseded`). A proxy in front must not buffer `text/event-stream`
  responses (the kernel sends `X-Accel-Buffering: no`) and its idle timeout must stay above
  `runtime.sseHeartbeatMs`.

### Object storage on the web origin

Browsers upload and download attachments and artifacts with presigned S3 URLs. Nothing in the compose
deployment publishes SeaweedFS. Instead, `web` proxies the bucket path on its own origin:

- The object-store extension signs URLs for `publicEndpoint` = `CAPYBARA_PUBLIC_URL`, path style, for
  example `https://capybara.example.com/capybara/<key>?X-Amz-...`.
- `web` forwards `/capybara/**` to `seaweedfs-s3:8333` and sets `Host` to the public host, which the
  signature covers.
  - Allowed methods: GET, HEAD and POST. At `/capybara` itself, only POST is allowed, so bucket
    listings are refused.
  - Dropped request headers: cookies, `Authorization` and forwarding headers.
  - Added response headers: `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`.
- Upload bodies are capped at `CAPYBARA_WEB_MAX_PACKAGE_BYTES` (default 50 MiB). The real object size
  limit is enforced by the storage's presigned POST policy (`attachments.maxBytes`, default 20 MiB).

The `web` variables, which compose sets for you:

| Variable | Compose value |
|---|---|
| `CAPYBARA_WEB_OBJECT_STORE_URL` | `http://seaweedfs-s3:8333` (unset = proxy off) |
| `CAPYBARA_WEB_OBJECT_STORE_BUCKET` | `capybara` (must equal the extension's `bucket`) |
| `CAPYBARA_WEB_OBJECT_STORE_PUBLIC_HOST` | `CAPYBARA_PUBLIC_URL` (the host of the extension's `publicEndpoint`) |

If you use external object storage with its own HTTPS endpoint that browsers can reach (for example
AWS S3), leave `CAPYBARA_WEB_OBJECT_STORE_URL` unset. Set the extension's `publicEndpoint` to that
endpoint, or leave it empty for AWS, and allow the web origin in the bucket's CORS rules. The README
section on object storage has CORS examples.

Also set `CAPYBARA_WEB_OBJECT_STORE_DIRECT_ORIGIN` on `web` to the origin of the presigned URLs. Pages
may connect to no other origin than their own, so without it uploads and file previews fail. For
example:

| Presigned URL | Value |
|---|---|
| `https://files.example.com/capybara/…` | `https://files.example.com` |
| `https://capybara.s3.eu-central-1.amazonaws.com/…` | `https://capybara.s3.eu-central-1.amazonaws.com` |

**Host signing for brokered S3 providers.** The host uses its guarded network client only for
`endpoint` (including the configured bucket host for virtual hosting, or the regional S3 origin
when unset). Redirects are refused. Set the final origin directly. `publicEndpoint` is exclusively
for signing browser requests and is never contacted by the signer. Set both to root origins.
The host holds the credentials and sends the signed result only to the authorized caller.
The provider coordinates operations through handles. Object bodies stay between the kernel
and the host transport. This contract does not change the bundled provider pin.

The broker explicitly sets region, credentials, endpoint, standard defaults and retry mode,
one attempt and checksums only when required. FIPS, dual-stack, acceleration and region
redirects are disabled. The pinned SDK has no single client switch for all shared configuration
reads. Keep the kernel environment free of AWS client overrides (`AWS_*`) and shared AWS profiles
(`~/.aws/config`). Configure storage through the provider's platform settings.

**Required isolated storage at startup.** Each replica must start a deployment lane and list
at most one entry under the reserved readiness prefix before publishing the store. The kernel
checks again before opening queues, schedules and gateway connections. This read checks backend
access only. A fresh installation without saved or supplied settings can still open the admin
console for configuration. An invalid, unreadable or partially supplied configuration blocks
startup. Use `/admin/plugins` for imports that need isolated storage. The CLI cannot run its lane.

If a replica exits before it listens, inspect its startup log for the plugin, revision and
readiness phase. Check approval of that exact revision, split database login provisioning,
migration status and the local isolation supervisor and capacity. For a backend failure, check
the private endpoint allowlist, bucket, region, clock and list permission using the reported
HTTP status and S3 code. Keep keys and signed instructions out of diagnostics. Restore the
last approved package and matching settings if needed, then restart the failed replica.
After startup, a lost required store fails readiness on that replica until reconciliation
probes it successfully. Liveness remains independent. Check every replica before resuming
a rollout. Never enable full access as an automatic fallback.

**Upgrade a required store only through isolated cutover (#1919).** Keep the installed
revision pointer on the approved version until publication. Moving it to an unapproved
revision can make every replica unready and prevent new replicas from starting, even
while the old generation can still serve calls. If this happens, restore the previous
approved pointer through the deployment rollback procedure. Review the exact candidate
at `/admin/plugins/pending` before attempting cutover again.

A transient backend error fails that operation and triggers a local read-only check.
Concurrent checks join the same probe. The first probe starts immediately, then a
one-second minimum interval limits additional checks during throttling. Request counts
never fence a replica. For a healthy store, a transient probe failure gets one confirmation
after one second within the same deadline. Two failed probes fence it. Startup, lane loss,
invalid credentials, denied access, signature mismatch and missing buckets fail closed
immediately. For RequestTimeTooSkewed, check NTP on both the kernel and storage servers.
Clock skew invalidates subsequent signed requests too, so this also fences immediately.
Loss requests one local reconciliation. If immediate recovery fails, expect to wait for
periodic reconciliation unless another change triggers it sooner. A retryable error does not guarantee that a write
had no effect. Check the owning operation's intent before retrying a write.

### More kernel settings: `compose.override.yaml`

`compose.yaml` passes the kernel only the variables listed in its `x-kernel-env` block. To set any
other key from [docs/config.md](../config.md), for example `CAPYBARA_CHANNELS__SHARE_SLACK` or
`CAPYBARA_PACKAGES__NPM_REGISTRY`, put it in a `compose.override.yaml` next to `compose.yaml`.
`docker compose` reads that file automatically when you don't pass `-f`. Add the variable to every
kernel service that reads it. When in doubt, add it to `init`, `api`, `worker` and `gateway`:

```yaml
# docker/compose.override.yaml
x-extra-env: &extra-env
  CAPYBARA_PACKAGES__NPM_REGISTRY: https://npm.internal.example.com
services:
  init: { environment: *extra-env }
  api: { environment: *extra-env }
  worker: { environment: *extra-env }
  gateway: { environment: *extra-env }
```

Compose merges these entries into each service's existing `environment`.

An invalid value of a field that has a preset or a default (`extensionHost.capacity.*`,
`metrics.*`) does not stop the kernel: it falls back and logs a warning, and the admin overview's
health section lists the paths. To check a config before a deploy, run the same check without the
database or Redis; it exits 1 when the config is invalid or a value fell back, and lists each path:

```sh
docker compose run --rm --no-deps api node /app/bin/capybara.mjs config check
```

## Prepare separate PostgreSQL logins

Docker Compose runs split roles with `db.rls` enforce by default: the quickstart's `.env` holds
the three login passwords (`CAPYBARA_DB_OWNER_PASSWORD`, `CAPYBARA_DB_RUNTIME_PASSWORD`,
`CAPYBARA_DB_PROVISIONER_PASSWORD`, independent hex values), and the one-shot `db-roles` service
runs `db-roles.sql` (beside `compose.yaml`) as the bundled superuser on every `up`, before `init`.
The first run creates the logins; every later one validates them, re-applies the grants and leaves
the passwords in place, so the service is idempotent. To run it on its own:

```sh
docker compose run --rm db-roles
```

For the bundled cluster only, the service also closes the maintenance database `postgres` to
PUBLIC (`REVOKE CONNECT ON DATABASE postgres FROM PUBLIC`), which the cluster rule (below)
requires. Nothing in the deployment connects to `postgres`, and the superuser needs no grant, so
it grants `CONNECT` to nobody; grant it yourself to any other login that uses that database. An
override that points the service at another cluster (`PGHOST`) must set
`CAPYBARA_DB_CLOSE_POSTGRES_DATABASE: "false"` for it: the other databases of a shared cluster
belong to their owners, and `db-roles.sql` itself only warns about them.

Use this on a dedicated Capybara database. The bootstrap administrator creates
`capybara_owner`, `capybara_runtime` and `capybara_provisioner`. Reruns validate existing roles
and leave their passwords in place. There is no shared extension login: each extension gets a
dedicated login (below).

`capybara_provisioner` is the login that manages extension logins. It needs PostgreSQL 16 or
newer, and the script refuses older servers. The provisioner is `LOGIN CREATEROLE NOINHERIT` with no superuser, database creation, replication or RLS
bypass, and a connection limit (`capybara.bootstrap_provisioner_connection_limit`, Compose
`CAPYBARA_DB_PROVISIONER_CONNECTION_LIMIT`, default 16; reruns validate it and do not change it). It gets `CONNECT` (with grant option, to grant it to
each extension login it creates) and `CREATE` on the Capybara database, `SET` on the
superuser-only parameter `temp_file_limit` (an extension login default), and nothing on the
`capybara` schema. Granting the parameter needs a superuser bootstrap
administrator, or one that holds `SET` on it with grant option. The script validates it on every run:
it refuses wider attributes, membership in any role other than a restricted, marked dedicated
extension login, roles that can act as it, objects it owns other than extension handoff tables
(and anything it owns in another database), and any privilege in the `capybara` schema. Because `CREATEROLE` can create login roles
cluster-wide, the script revokes `CONNECT` on the Capybara database from PUBLIC and grants it
explicitly to the Capybara roles and the previous application login. It grants extension logins
nothing: the provisioner grants each login it administers `CONNECT` itself, and a login it does
not administer (from an older release, or an orphan) is not reopened. Grant `CONNECT` yourself to
any other login that must reach the database (a watchdog or monitoring login). The script refuses independently owned objects in the kernel
schema other than relations, sequences, routines and installed extension members. It also
refuses objects owned by a role other than `capybara_owner` or the previous application login
(`CAPYBARA_DB_LEGACY_ROLE`, default `capybara`). The owner owns `capybara` and the journal.
Runtime can read the journal and use core application data, sequences and routines. Runtime
cannot create objects or access plugin schemas, except what it needs as the effect relay:
`USAGE` on a plugin schema whose handoff table `capybara_provisioner` owns, and `SELECT`,
`DELETE` and `UPDATE` of the delivery columns on that table. Reruns keep those grants, for a
disabled extension too, so its owed effects stay deliverable. Extension logins use pgvector in `public`. The
script rejects application objects there and objects that any login reaches through PUBLIC.

On an external dedicated database, a bootstrap administrator can run the same SQL in one
transaction. Set the transaction-local settings `capybara.bootstrap_owner_password`,
`capybara.bootstrap_runtime_password` and
`capybara.bootstrap_provisioner_password` securely on that connection before executing
the file. If the previous login was renamed, set
`capybara.bootstrap_legacy_role` on that transaction as well.

**The cluster rule.** Extension logins are cluster-wide roles, and `CREATEROLE` lets the
provisioner create login roles. So **every database of the PostgreSQL cluster must
refuse `CONNECT` to PUBLIC**, not only the Capybara one: the maintenance database `postgres`
included (its default ACL admits PUBLIC), and on a shared cluster the other teams' databases too,
which their owners must close. `capybara migrate`, `init` and every serving start check the
database ACLs (the same preflight as the PostgreSQL 16 check) and refuse while any
database that accepts connections still grants PUBLIC `CONNECT`, naming each with the exact
statement (`REVOKE CONNECT ON DATABASE "postgres" FROM PUBLIC;`; grant `CONNECT` explicitly to the
roles that use it first). For the Capybara database itself the fix is a `db-roles.sql` run. There
is no setting to skip the check: `pg_hba.conf` rules are additional hardening, but the check reads
the ACL, so the `REVOKE` is required. `db-roles.sql` prints a warning for each other open database.
The check skips template databases; as optional hardening, also run
`REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;` (`template1` accepts connections, though new
databases do not inherit its ACL).
This query lists them:

```sql
SELECT d.datname FROM pg_database d
WHERE NOT d.datistemplate AND d.datallowconn
  AND EXISTS (SELECT FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
              WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT');
```

**One Capybara database per cluster per provisioner.** `capybara_provisioner` may own handoff
tables in one database only (`db-roles.sql` refuses ownership in another), so a cluster holds one
Capybara database for it. Several Capybara databases on one cluster would need separate provisioner roles, which is not supported now.

**Reach, stated plainly.** The provisioner reaches every extension's data, through `SET ROLE` to
any login it administers: a different reach from the runtime login's, not a narrower one. Any
replica that holds the master key and the runtime login can also read `extension_db_logins` and
unseal every extension password. So keeping `CAPYBARA_DB__PROVISIONER_URL` out of `api` and
`gateway` does **not** bound extension-data exposure; it bounds role management (creating,
altering and dropping logins).

**The Compose layout.** `compose.yaml` builds every database URL from `.env`, which holds secrets:
keep it root-owned with mode `0600`.
- `api`, `worker` and `gateway` serve as `capybara_runtime` (`CAPYBARA_DB__URL`), with
  `CAPYBARA_DB__RLS=enforce`; so does `init`.
- `init` also gets `CAPYBARA_DB__MIGRATION_URL` (`capybara_owner`) and
  `CAPYBARA_DB__PROVISIONER_URL` (`capybara_provisioner`). Its shell unsets the migration URL after
  `capybara migrate`, before bootstrap and admin setup; the provisioner URL stays for the reconcile
  step.
- The `worker` gets `CAPYBARA_DB__PROVISIONER_URL` too; `api`, `gateway` and `web` never get an
  elevated URL.

A plain `docker compose up -d` runs `db-roles` and `init` again, even after a successful one-off
init, so the passwords stay in `.env`. Setting `CAPYBARA_DB__MIGRATION_URL` or
`CAPYBARA_DB__PROVISIONER_URL` in `.env` to a whole URL replaces the one Compose builds (an
external database). A missing password does not fail interpolation (so an override with its own URLs needs
none of them): `db-roles` refuses to run without the three, and `init` refuses any of its URLs with
an empty password (`user:@host`, what Compose builds from a missing one), each naming the variable.
A passwordless (trust) login needs a URL without the `:`, or is not supported on the Compose path.
Use `docker compose config --quiet` to validate interpolation without printing the URLs.

`CAPYBARA_DB__URL` is the runtime URL of every process (`init`, `api`, `worker`, `gateway` and the
CLI). Each extension connects as its dedicated `cap_ext_…` login, derived from the
database and extension names, on the host, port, database and parameters (TLS included) of
`CAPYBARA_DB__URL`. Its password is generated by the kernel and kept sealed in
`capybara.extension_db_logins` under the master key (`capybara secrets rewrap` covers it); no
password file and no shared login exist. The `worker` role creates, re-asserts, disables and
purges these logins through `capybara_provisioner`, so it needs
`CAPYBARA_DB__PROVISIONER_URL` (it refuses to start without it); `api` and `gateway` never get that
URL. Approving or enabling an extension owes a reconcile of its login; disabling or uninstalling it
(its data kept) disables the login. An extension whose login is not ready stays off (the start
gate, shown on its Extension tab as "Database login not ready" with the cause and a Retry for the
super admin) and never falls back to another login. An uninstalled extension's data stays until
the super admin confirms "Uninstall and delete data" on its page (typing its name), which is
refused while a catalog plugin still ships it (delete the plugin first); the worker then drops its
schema and login. `capybara extensions
db-login rotate <name>` seals a new password that the worker applies and promotes. A replica
follows a rotated password on the next connection: through a bus hint, or by retrying once with
the current and then the pending password when PostgreSQL refuses the old one (at most once per
extension every 30 seconds on a replica; when both fail, the worker re-asserts the password).

**Init reconciles synchronously.** After `capybara migrate`, `capybara bootstrap` and
`capybara bootstrap approve`, `init` runs `capybara extensions db-login reconcile`: every login
desired active is reconciled through the provisioner, one extension at a time, with a few retries
for transient failures. The first `up` therefore serves with every builtin extension's login
ready, and grants another hand took away from an active login are restored (`db-roles.sql` reruns
leave the relay's grants alone).
It prints `<extension>: ready` or `<extension>: failed: <code>` per extension. A login that is
not ready is a warning naming the extension and its cause: that extension stays off (the start
gate), the others serve, and the super admin retries it from the Extension tab (or the next `init`
does). `init` fails only when a required bootstrap extension's login is not ready, since the
kernel does not serve without it; one broken optional extension never blocks `up`.

A database that still runs one login (a volume or database from a release before split roles) is
not supported, and there is no conversion: reset the deployment
([Upgrading](upgrade.md#single-login-database-mode-removed)). Serving and administrative commands
whose login lacks database `CREATE` or does not own the kernel schema verify the migration journal
read-only. A stale schema stops startup with instructions to migrate as the schema owner.

Schedule `docker/extension-db-watchdog.sql` on the target database using a database operator with
permission to inspect and terminate extension sessions: a login (with `CONNECT` on the database)
that holds the predefined roles `pg_read_all_stats` (to see other sessions' state) and
`pg_signal_backend` (to terminate them), or a superuser. Never make it a member of an extension
login: the reconcile refuses a login that has one. Run
it independently of the kernel and child processes. It uses the 60-second statement and 30-second idle transaction limits by default.
When changing those budgets, configure the watchdog session's
`capybara.extension_watchdog.statement_ms` and `capybara.extension_watchdog.idle_transaction_ms`
settings to match. An extension login can change its own `statement_timeout` and password. The
watchdog enforces the query budget independently. A password the extension changes itself is
re-asserted from the sealed one by the worker.


## Roles and scaling

One kernel image runs any combination of three roles. `capybara start` runs all three unless told
otherwise.

| Role | Does | Scale by |
|---|---|---|
| `api` | The HTTP API behind `web` (`/api/v1/*`, extension routes) | CPU and request rate. Stateless. |
| `worker` | Agent runs, every BullMQ queue consumer (channel inbound and outbound delivery, evals, titles, usage reports, maintenance, extension jobs) and every periodic job (sweeps, cleanups, marketplace refresh, drift scan, extension reconcile, the gateway check) | Queue backlog and run concurrency. Serves only `/healthz` and `/readyz`. |
| `gateway` | IM long connections (Slack Socket Mode, Lark long connection) and the channel webhook route | For availability and to spread connections; see below. |

- **Choosing roles:**
  - `CAPYBARA_ROLES` accepts a comma-separated list (`api,worker`) or a JSON array
    (`["api","worker"]`).
  - `capybara start --role api,worker` overrides it.
  - The three published images differ only in their default `CAPYBARA_ROLES`: `api`, `worker` and
    `gateway`. They are built from one Dockerfile with the build argument `ROLES` (comma-separated or
    a JSON array, default `api,worker,gateway`):
    `docker build -f docker/kernel.Dockerfile --build-arg ROLES=worker .`.
- **Permission configuration activation.** Normal startup initializes a fresh deployment
  or joins a matching publication. A missing publication with existing authority blocks startup.
  Use the [offline cutover](../development.md#public-network-cutover-for-devices-without-an-owner)
  for the v3 to v4 conversion. A mismatch gates only that replica's permission
  operations; it cannot replace the active configuration. To intentionally activate the resolved
  source plus environment configuration, run
  `capybara start --activate-permission-config <expected-active-hash>` using the lowercase 64-hex
  active hash from the mismatch diagnostic. This start-only option works with every role and
  publishes after migrations, before extensions and role startup. It is an operator CAS precondition,
  not a secret or a config/environment setting. See [rollout and rollback](upgrade.md#permission-configuration-rollout).
- **Periodic jobs run on `worker` only.** Each runs once per period across all worker replicas
  (another replica's attempt logs at info, not error). A deployment without a `worker` process runs
  none of them and consumes no queue. A starting worker runs no periodic job before its start
  sequence (migrations, the bootstrap step, the extension load) has finished; a tick that fires
  earlier logs `cron skipped: the scheduler is not started` at info. The marketplace refresh and the
  connector drift scan also run once right after a worker starts.
- **Stopping.** On SIGTERM or SIGINT a process answers `/readyz` with 503 at once, aborts a start in
  progress, drains its runs, jobs and extension calls, closes its queues, then Redis and PostgreSQL,
  all within a 30 s budget, and exits 0 (1 if the stop failed). A second signal exits 1 at once.
  When Redis is unreachable the stop takes the whole budget: queue connections that cannot close are
  abandoned rather than holding the exit.
- **Unhandled errors.** `capybara start` logs an unhandled promise rejection or uncaught exception
  without crashing on the spot: `/readyz` answers 503 at once (`/healthz` stays 200), the process
  runs the same graceful stop as on SIGTERM (drain within the 30 s budget) and exits 1, so any
  restart policy (Kubernetes, `restart: unless-stopped` in compose) starts a clean process.
  Readiness alone would restart nothing. More than 5 of them within 60 s exit 1 at once. Every other
  `capybara` command still exits 1 on the first.
- **Redis outages and leases.** Conversation runs, IM long connections, sandbox commands and org
  quota slots hold Redis leases renewed every third of their TTL. A holder whose renewals keep
  failing gives up one renewal period before the key could expire (two thirds of the TTL after its
  last successful renewal) and logs `lock lost: <key>`: a run that lost its conversation lease is
  re-queued and resumes on another worker, a long connection reconnects, and a lost quota slot lets
  the run go on (the org may briefly exceed its concurrency). So after a Redis outage longer than
  about two thirds of a lease TTL (`runtime.jobLockMs`, `channels.leaseTtlMs`) expect re-queued runs
  and reconnects, never two holders of one lease.
- **IM needs a gateway.** Since 0.1.0, IM long connections run **only on processes with the `gateway`
  role**. A deployment whose processes don't include `gateway` receives no IM messages. Two log lines
  catch this:
  - At startup, a process with `worker` but not `gateway` logs at info: `this process runs the worker
    role without gateway; channel long connections are held only by processes with the gateway role`.
  - A worker job checks every minute and warns when active channel connections (long connection or
    webhook) have no live gateway replica with their extension loaded: `active channel connections have
    no live gateway replica with their plugin loaded; add the gateway role to a process
    (CAPYBARA_ROLES) that can load the plugin, or they receive no messages`.

  Outbound delivery and the processing of inbound messages still run on `worker`.
- **Gateway fair share.** Each channel connection's long connection is held by exactly one gateway
  replica, under a lease in Redis.
  - Replicas send heartbeats per channel extension and share each extension's connections. For an extension
    with `runnable` connections and `live` gateway replicas, a replica's target is
    `floor(runnable / live) + (rank < runnable % live ? 1 : 0) + shareSlack`, where `rank` is the
    replica's position among the live replica ids (sorted) and `shareSlack` is
    `channels.shareSlack` (default 1).
  - A replica above its target hands back one connection per scan round (`channels.scanIntervalMs`,
    default 10 s), and another replica picks it up.
  - `shareSlack` is how many connections a replica may hold above its fair share before it hands any
    back. A higher value means fewer handoffs when replicas come and go, at the cost of a less even
    spread. `0` keeps the spread exact.
  - When a gateway dies, its leases expire after `channels.leaseTtlMs` (default 30 s) and the
    survivors take over.

  Run two or more gateway replicas for availability. Adding replicas spreads connections; it doesn't
  add throughput, because the work happens on `worker`.
- **Usage reporting (`usage.report` hooks).** When an extension registers a `usage.report` hook, every
  model call's usage event is delivered to it through the BullMQ queue `cap-kernel-usage-report`,
  processed by the `worker` role (so deployments with such extensions need a worker, and Redis).
  - A job per usage event, retried up to 5 times (2 s doubling) on any replica. The job is owed in
    the outbox with the usage event, so a crash or a Redis outage delays it, never loses it. Usage
    written while no enabled extension declares `usage.report` is not reported later.
  - Redis retention: completed jobs are kept for 24 hours and at most 100 000; failed jobs (given up, or a target that was dropped because it cannot take
    deliveries) are kept for 7 days and at most 100 000. A failed job can be retried by hand: its
    pending list holds only the extensions that did not get the event.
  - `hooks.usageReportConcurrency` (default 16 jobs per worker replica) is read when the worker
    starts, so changing it needs a restart; `hooks.timeoutMs` (hot) limits each delivery call.
  - Extension hook failures never block a conversation, except a policy hook denying a call; see
    [Writing extensions](https://github.com/capybara-hq/core/blob/main/.agents/skills/writing-extensions/SKILL.md).
- **The api trusts one proxy hop.** `http.trustProxy: 1` is right for `api` only when nothing but
  `web` can reach it. `web` drops forged forwarding headers and sets `X-Forwarded-For` to the real
  peer address. The kernel needs this address for the per-IP login rate limit and for session records.
  `web` must be started with `node server.mjs`, which the image does. The Next standalone server and
  `next start` forward no `X-Forwarded-For` at all, so the kernel sees every client as `web`'s address
  and all clients share one login rate limit. If `api` is also reachable another way, use a list of
  trusted proxy addresses instead of a hop count, e.g. `CAPYBARA_HTTP__TRUST_PROXY='["10.0.0.0/8"]'`.
  Extension routes count public callers by this same address, so a wrong `trustProxy` either
  gives every client one shared quota (too few hops trusted) or lets a client pick its own address
  with a forged `X-Forwarded-For` (an untrusted hop trusted).
- **Extension route limits** (`extensionHost.routes`, platform-only and hot). Requests per minute
  per route and caller are counted in Redis, so they hold across replicas. Open streams and
  WebSockets are counted **per replica**: with `publicConcurrent: 4` and three `api` replicas, one
  client may hold up to 12 open streams on a route. Lowering a limit does not cut open
  connections; new ones count against the new value. A stream or socket ends at
  `publicStreamSeconds` / `accountStreamSeconds` (or an embed token's expiry). When Redis is down
  the request limits fail open, except isolated routes reached without an account, which answer
  503. Refusals are counted in `capybara.extension.route.rejections`. WebSocket routes share the
  server's one upgrade listener with the gateway role's device routes; a proxy in front of `api`
  must pass `Upgrade` for `/plugins/` as it does for `/device/`.

### Disposing of irrecoverable usage reports

When destructive retention is enabled, a durable delivery obligation keeps the source
available after a failed job expires from BullMQ. Retry a failed job with the queue's
remaining target list when delivery can still be recovered. For an irrecoverable report,
a deployment database operator may abandon one exact obligation with a super admin's
recorded approval and a reason. Abandonment releases the retention hold on the source
and records the undelivered report in the org audit log.

1. Identify the org and the exact `job_id` from `capybara.usage_report_obligations`.
   Conversation report IDs are `usage-<conversation-id>-<seq>`; standalone usage
   report IDs are `usage-model-<usage-id>`.
2. Verify that the job is absent or terminally failed in `cap-kernel-usage-report`.
   Remove that exact failed job from BullMQ if it still exists. Keep manual requeue
   disabled for that job during the operation. Leave any waiting, active, delayed,
   or outbox-owned delivery to its normal worker.
3. Set the psql variables `org_id`, `job_id`, `actor_account_id` (the approving super
   admin) and `reason` (a nonempty reason without report content). Run this transaction
   using the deployment maintenance role. One returned row confirms abandonment and
   the audit entry. Zero rows means no disposition was applied. The next eligible
   retention batch rechecks its normal recovery, policy, and deletion conditions.

```sql
BEGIN;
WITH abandoned AS (
  DELETE FROM capybara.usage_report_obligations AS obligation
  WHERE obligation.org_id = :'org_id' AND obligation.job_id = :'job_id'
    AND btrim(:'reason') <> ''
    AND NOT EXISTS (
      SELECT 1 FROM capybara.outbox AS owed
      WHERE owed.org_id = obligation.org_id AND owed.job_id = obligation.job_id
        AND owed.queue = 'cap-kernel-usage-report'
    )
  RETURNING obligation.org_id, obligation.job_id
), finished AS (
  UPDATE capybara.model_usage AS usage
  SET reported_at = COALESCE(usage.reported_at, now())
  FROM abandoned
  WHERE usage.org_id = abandoned.org_id
    AND 'usage-model-' || usage.id::text = abandoned.job_id
)
INSERT INTO capybara.audit_events (org_id, actor_account_id, action, target, detail)
SELECT org_id, :'actor_account_id', 'retention.usage_report_abandoned', job_id,
  jsonb_build_object('reason', :'reason')
FROM abandoned
RETURNING id;
COMMIT;
```

### Org purge and account erasure

Cloud activation remains disabled. Before enabling isolated cloud providers, verify independent
create receipts, delayed-send fencing, endpoint pinning and exclusive ownership for every adapter.
Use separate migration and runtime roles. Check schema and global default privileges for the owner,
current relation grants and inherited memberships. Only the owner and kernel runtime may have
cleanup storage access. The off dialect sends no scope settings, so any extra grant is unsafe.
A role check failure must be resolved before staging. Do not bypass it by granting a worker ownership.

The deletion dialog shows the number of unconfirmed resources. Confirm again if the set changes.
Account erasure leaves unresolved personal-device work inside the org after retirement and the
existing device checks. Org erasure waits out the recovery hold and locks the tombstone. It can
then transfer the original resource to deployment cleanup. A confirmed stop and exclusive ownership
are required before erasure can delete the resource and its filesystem. Ordinary stops never delete.

An org credential for an identified resource may remain sealed solely for cleanup for up to seven
days or 20 consecutive failed attempts, whichever comes first. A failed attempt backs off for one
minute initially and doubles up to six hours. The original cutoff survives takeover. Platform keys
belong to the deployment. Keep old E2B keys valid at the provider until dependent work drains.
Revoking a key early can push that work to abandonment. Cloud resources that cannot be stopped
within the cap are abandoned. Undeleted resources may retain content and incur charges.

An unknown ID with an org credential is abandoned after the bounded terminal lookup pass.
Deployment credentials permit read-only lookup until the same recovery cap. In **Admin → Audit**,
a super admin can inspect abandoned unresolved candidates for 30 days. Each entry contains the
allocation UUID, provider, deployment, engine, generation, role and original creation time, plus
the marker to search the provider console for: the allocation UUID for Docker, and for E2B the
`capybara-sandbox-name` metadata the kernel computes from the marker secret (none when the secret
is missing or fails its check, see [The E2B marker secret](#the-e2b-marker-secret)). Check
ownership in the provider console before manual cleanup. A copied marker cannot prove ownership.
No action is available from this list.

Monitor `capybara.device.cleanup_registry` (bytes including indexes), `capybara.device.cloud_erasure`
(counts by outcome), `capybara.device.erasure_staging_rounds` (staging rounds per org erasure job)
and `capybara.device.cleanup_attempts` (overdue and late callbacks).
A deployment wakeup carries no tenant or resource identifier. The worker also scans for overdue
work every minute, even while new org erasures are paused.
The spent-digest registry has no TTL. It grows by one entry per distinct registered identity
for the deployment lifetime. Budget 48 bytes of payload per entry (a 16-byte key version
and a 32-byte digest), plus PostgreSQL row and index overhead. Monitor aggregate size and
growth without exporting identities. Removing old entries defeats replay protection.

Abandoned device candidates disappear from runtime reads after 720 hours. A separate ticket
contains a random UUID and the next UTC hour boundary at or after expiry. The five-minute
sweep removes up to 32 due tickets per pass even when erasure is paused. Rounding, backlogs
and downtime may delay physical deletion. Investigate increases in
`capybara.device.orphan_expiry_failures` without logging candidate data.

Erasure requires both `retention.destructiveEnabled` and `retention.erasureEnabled`. The latter
defaults to false. Set them after previous API, model-serving, gateway, and worker replicas
have drained and the object and device providers used by the deployment are available.
The previous prefix scheduler operates until the erasure gate is enabled. The replacement
worker verifies an earlier storage purge by listing the target prefixes again.
Requests remember a keyed fingerprint of the object-store version and its full configuration.
Keep the provider configuration and active sealing key stable while work is pending. If
`storage-provider-changed` blocks a request, restore the captured provider configuration and
key before resuming. For tombstones recorded without a provider fingerprint, verify every historical
location when recording external evidence. A current empty prefix alone cannot verify an
older bucket.

Deleting an org records a purge request. It keeps the recovery hold and waits for the
configured storage deadline. A super admin can submit an account erasure in **Accounts**,
after transferring the last active ownership of any surviving org. The request disables the
account and revokes credentials. Keep the opaque receipt URL to follow progress after the
account leaves the list. Completed receipts expire after 30 days. The super admin health
overview lists blockers for both kinds of work.

An external or ownership blocker preserves the sources needed to resolve it. If the kernel
cannot verify an adapter or earlier cleanup, open the work ID in **Admin → Health → Blocked retention work**
and use the [reviewed deletion map](../superpowers/plans/2026-12-03-erasure-deletion-map.md)
to check the corresponding resources. Confirm the version and exact target in each adapter,
check its outstanding jobs and writes, and verify the cleanup or preservation of shared data.
Use the report abandonment procedure above for irrecoverable usage deliveries.
An absent queue job or an older storage completion timestamp is insufficient evidence.

A `usage-delivery` blocker can include an older standalone usage row with neither a recorded
outcome nor an obligation. After following the queue checks above, verify delivery from the
receiver or get approval to abandon that exact report. A deployment database operator may
then mark it settled and audit the disposition in the same transaction. Use the same variables
as the report abandonment procedure and a nonempty evidence reference or abandonment reason.

```sql
BEGIN;
WITH settled AS (
  UPDATE capybara.model_usage AS usage
  SET reported_at = now()
  FROM capybara.accounts AS actor
  WHERE usage.org_id = :'org_id'
    AND 'usage-model-' || usage.id::text = :'job_id'
    AND usage.reported_at IS NULL
    AND actor.id = :'actor_account_id' AND actor.is_super_admin AND actor.status = 'active'
    AND btrim(:'reason') <> ''
    AND NOT EXISTS (
      SELECT 1 FROM capybara.usage_report_obligations AS obligation
      WHERE obligation.org_id = usage.org_id AND obligation.job_id = :'job_id'
    )
    AND NOT EXISTS (
      SELECT 1 FROM capybara.outbox AS owed
      WHERE owed.org_id = usage.org_id AND owed.job_id = :'job_id'
        AND owed.queue = 'cap-kernel-usage-report'
    )
  RETURNING usage.org_id
)
INSERT INTO capybara.audit_events (org_id, actor_account_id, action, target, detail)
SELECT org_id, :'actor_account_id', 'retention.legacy_usage_report_resolved', :'job_id',
  jsonb_build_object('reason', :'reason')
FROM settled
RETURNING id;
COMMIT;
```

A super admin with a web session can record verification from the receipt for
`external-cleanup-unverified` or `catalog-or-tool-ownership-unverified`. The account receipt
also links to this form for its external blocker. Record the reason and an opaque evidence
reference, keeping personal data and credentials out of both fields. The kernel writes the
approval to the platform audit log and queues the worker to recheck the request. Evidence is
specific to the blocker displayed on the receipt. If another blocker appears, verify that
dependency separately before recording its evidence.

Remote messages, provider backups, and free-form quotes on other people's records may persist.
The kernel verifies managed cleanup where it has a provider contract and reports unresolved
managed effects as blockers.

## Extensions

Every extension is installed from a plugin package (an npm-pack tgz with
`.capybara-plugin/plugin.json`). Installing, enabling, upgrading and disabling extensions don't need a
restart.

**Bootstrap plugins.** The fixed set every deployment needs is pinned in
`packages/kernel/bootstrap.json` by exact version and sha512: `object-store-s3` (storage) as a
required entry, `skills-core` and `file-preview` as builtin entries (on in every organization; a
change to this set is a maintainer decision, checked by `check:bootstrap`). The same manifest pins
optional preinstalls: `openai-compatible`, `anthropic`, `openai`, `deepseek`, `bailian`, `ark`,
`connector-mcp`, `connector-openapi`, `jina`, `device-docker`, `device-local` and `todo`. They are
installed and enabled on the deployment, but each organization gets them off until an org admin
switches them on (catalog scope `optional`), except `device-local` (local devices), which the
manifest gives `scope: "all"`: on in every organization, and an org admin may switch it off. On a
deployment where `openai-compatible` was still a required entry, it keeps scope `all` when it
becomes optional: it stays on in every organization (now through an org install) until an org
admin switches it off. A super admin may disable or uninstall any of them, and owns its scope
after the first import; an uninstalled one is not reinstalled by later bootstrap runs.
The image carries no packages: the bootstrap step obtains them once per manifest. They are not built
into the CLI any more.

- **Where the packages come from.** For each pinned plugin, a `*.tgz` in the offline directory
  (config `bootstrap.dir`, `CAPYBARA_BOOTSTRAP__DIR`: `/app/bootstrap` in the image, empty;
  `./bootstrap` from a source checkout) whose sha512 equals the pin is used, whatever its file name;
  otherwise the pinned version is downloaded from `packages.npmRegistry` (default the public npm
  registry; `packages.npmToken` for a private one) and must match its pinned sha512. Only the pin is
  trusted; the registry's own metadata is not. Behind a proxy set `net.httpsProxy` (see **Egress
  proxy** below; `HTTPS_PROXY` / `NODE_USE_ENV_PROXY` are not read), and list an internal https
  registry in `net.noProxy`.
  - **Offline deployments:** run `npm pack @capybara-hq/plugin-<name>@<version>` for every entry of
    `bootstrap.json` (its pinned versions; an optional entry left out only fails with a warning and is
    retried on the next start) on a machine with npm access, copy the files into a host directory and mount it at `/app/bootstrap`
    on `init` (and on any kernel service that might run the step first), e.g.
    `volumes: ["./bootstrap:/app/bootstrap:ro"]` in a `compose.override.yaml`. Or point
    `CAPYBARA_PACKAGES__NPM_REGISTRY` at an internal mirror serving the same tarballs.
- `capybara bootstrap` installs them: compose's `init` runs it after `migrate` (`--dir <path>` overrides
  the offline directory). When the step is already done it reads nothing and needs no network.
  Otherwise, holding a PostgreSQL advisory lock (replicas starting together run it once, and download
  once), it obtains and checks every package before writing anything. A download that fails
  transiently (a dropped connection, a timeout, HTTP 408 / 429 / 5xx) is retried up to three times,
  about 8 seconds in all per package; then, or at once for a 404, a refused connection or a
  refusal by the network rules, `bootstrap.download_failed` (naming the registry and the offline
  directory), `bootstrap.integrity_mismatch` (a download that differs from the pin) or
  `bootstrap.missing_file` name the plugin. Each one is imported into the catalog with source
  `bootstrap`, installed, approved (audited `extension.permissions_approved`, source `bootstrap`) and
  enabled. A run is recorded once per manifest (table `bootstrap_runs`, audit `bootstrap.completed`),
  so later runs print `Bootstrap already done ...; nothing to do.` If a required plugin fails to
  install, or a package can't be obtained or doesn't match its pin, it prints why and exits 1, so
  `init` fails and the kernel services don't start. If only optional plugins fail (after a second
  pass), it prints them as warnings and exits 0, so the services start, as `capybara start` would.
  Either way nothing is recorded as done and the next `up` retries.
- `capybara start` always runs the step too when it isn't done yet (a deployment without an `init`
  container, or a source checkout). A replica never starts listening while a required plugin failed
  to install; a failed optional one is logged and retried on the next start.
- Both are **required**: enabled in every organization, existing and future, and they can't be
  disabled or uninstalled (409 `extension.required`; the admin console shows them as "Required").
  A super admin can still upgrade them, and they still need their deployment config
  (`object-store-s3`: endpoint, bucket and credentials, which compose sets with
  `CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__*`; or from the admin console). `capybara extensions list`
  shows them with source `bootstrap` and state `required`.
- **When you upgrade the image** and its manifest raises a version, the next bootstrap run upgrades a
  plugin still at the older bootstrap version (the new version's extra permissions are approved and
  audited) and keeps whether it was enabled. A plugin you upgraded further by hand is left alone; it
  is never downgraded. An entry dropped from the manifest is not uninstalled, it only stops being
  required.

Every other official plugin is published on npm as `@capybara-hq/plugin-<name>` and installed at
runtime:

- **Admin console:** Admin → Plugins → Import (`/admin/plugins/import`): importing a plugin installs and
  enables its extension, and each plugin's Extension tab (Admin → Plugins → the plugin) manages
  the installed extension: its deployment status, permissions and configuration. Upload a `.tgz` or enter an npm package name and version, review the
  permissions, then confirm.
- **CLI**, inside a running kernel container:

  ```bash
  docker compose exec api node /app/bin/capybara.mjs extensions install npm:@capybara-hq/plugin-slack --yes
  docker compose exec api node /app/bin/capybara.mjs extensions review slack
  docker compose exec api node /app/bin/capybara.mjs extensions approve slack --yes --review-hash <hash>
  docker compose exec api node /app/bin/capybara.mjs extensions enable slack
  docker compose exec api node /app/bin/capybara.mjs extensions list
  ```

  `docker compose run --rm api extensions ...` works too: the image's entrypoint is the CLI. `--yes` on
  `install` only skips the install confirmation. A new extension still needs `approve`, and a new install
  starts disabled. `approve` needs the `--review-hash` that `extensions review` prints (and
  `--acknowledge-full-access` for each full-access realm it lists); see **Extension permissions** below.
- **Where packages are stored:** packages installed through the admin console go to object storage
  (`deployment/plugins/blobs/`). Packages installed with the CLI, and the bootstrap packages, are stored
  in PostgreSQL (the object store may itself be a bootstrap plugin). Each replica unpacks them into its local `extensionHost.dir`,
  which is a cache that can be emptied at any time. If you move to another bucket or endpoint, copy the
  `deployment/` prefix too.
- **Object-store outages block extension starts:** every start, reload and migration of an installed
  extension reads its package from where it is stored (object storage or PostgreSQL) and checks the
  cached files against it; a replica never loads an extension from `extensionHost.dir` alone. While
  the object store is unreachable, extensions whose packages live there do not start (their status
  shows the failure) and those already running keep serving; they start once the store answers. The
  unpacked files are read-only: empty the cache with a recursive delete, not by editing files in it.
- **npm registry:** `packages.npmRegistry` (default `https://registry.npmjs.org`). For a private
  registry, set its token in `packages.npmToken`.
- **Official marketplace:** the git repository `https://github.com/capybara-hq/plugins.git`
  (`marketplaces.official.url`; a git marketplace, so it takes no mirrors: point the URL at a mirror
  repository instead). It is on by default (`marketplaces.official.enabled: true`); browsing it is
  read-only and nothing is imported without an admin. An offline deployment sets
  `CAPYBARA_MARKETPLACES__OFFICIAL__ENABLED=false` (with `docker/compose.yaml`:
  `CAPYBARA_OFFICIAL_MARKETPLACE=false` in `.env`): the admin console's marketplaces page then shows
  it as offline and the kernel never fetches it. Custom marketplaces, npm installs and manual
  uploads work either way, and the bootstrap plugins need no network at all.

Extension lifecycle, permissions and the trust model are described in
[.agents/skills/writing-extensions](../../.agents/skills/writing-extensions/SKILL.md).

### Extension permissions

The [permission model](../superpowers/specs/2026-12-04-extension-permission-model-design.md) is
enforced. The kernel records a revision grant (plugin, version, sha512) for every reviewed
approval, and an extension loads only when its exact revision has a live grant covering every key
it declares. Where it runs follows the execution decision: isolated when nothing forces full
access, in the kernel process only under a grant that covers every full-access realm this host
forces (`host.no-isolation` on a host without isolation, a provider contract without an isolated
form, ...); a revision whose grant does not cover them waits for a new review. A revision that
runs isolated is not served by a replica whose isolation supervisor fails (that replica reports it
unavailable and logs an error naming it; a call that replica takes gets a clear unavailable error,
work is not routed around it; the replicas whose supervisor is ready keep serving it, and the admin
console shows the extension as degraded),
never in the kernel process instead. A config-declared extension without an isolated archive always
runs in the kernel process: the operator chose that module in the deployment config, and its grant
must still cover what it declares. An extension uses only the capabilities
it declares (`ctx.kv`, `ctx.lock`, `ctx.bus`, `ctx.queue`, `ctx.outbox` included): an undeclared
one is refused. A required bootstrap pin or config-declared extension without a serving grant
stops the kernel from starting, naming the revisions, the batch hash and the command to run.
Rollout steps: [release.md](release.md#permission-model-rollout).

- **The review.** Each revision's review lists its permissions with the purposes the publisher
  declared, the org scope, the publisher evidence (verified npm provenance, or `pin-only`) and,
  per realm (server, browser, device), whether it runs isolated or needs full access and which
  forcing keys force it (`host.no-isolation` when the host has no isolation configured, an
  extension point or config the isolated tier cannot serve). The review hash binds that content
  and the host profile: whether `extensionHost.isolation` is configured on any live replica. The
  supervisor's live state is shown beside it and is not hashed, so a passing or failing probe does
  not change the hash. A legacy revision without purposes is listed as **Republish with
  purposes**.
- **Approving.** In the admin console, the plugin's Extension tab shows the review and approves it
  (`POST /api/v1/admin/extension-permissions/:name/approve` with the review hash); full access is
  acknowledged per realm. The import and upgrade confirmation records the grant the same way.
  Approval records the revision grant as human security consent. The Platform tool can show the
  review and link to its page (`extensions.permission-review`). From the CLI:

  ```bash
  docker compose exec api node /app/bin/capybara.mjs extensions review
  docker compose exec api node /app/bin/capybara.mjs extensions approve slack --yes \
    --review-hash <hash> [--acknowledge-full-access server,browser]
  ```

  `extensions review` prints each review and the exact approve command. A stale hash is refused.
  An upgrade that only narrows, or keeps a full-access realm with a subset of its forcing keys
  under the same verified publisher, continues the live grant; anything else needs a new review.
  A downgrade is a rollback and needs a review too.
- **Bootstrap.** `capybara bootstrap review` shows the review of the bootstrap pins and the
  config-declared extensions with its batch hash, and `capybara bootstrap approve --review-hash
  <hash>` grants the batch (audited as operator). An operator who reviews in advance can preseed
  the hash in `bootstrap.approvedReviews` (`bootstrap review --print-review` prints the entry; audited
  as operator (config)). `docker/compose.yaml` preseeds the hashes of this release's pins for a
  fresh deployment with and without isolation configured (`docker/bootstrap-preseed.json`), so
  the quickstart needs no approval step. The bootstrap review is computed offline for the
  deployment's host profile (isolation configured on any live replica). A stale preseed grants
  nothing; the start gate names the current hash. A preseed never replaces a live grant and never
  restores a revoked key: `capybara bootstrap approve --review-hash <hash> --restore <plugin>`
  restores the revoked keys of the named bootstrap entries (the operator's CLI only).
- **Revoking.** `POST /api/v1/admin/extension-permissions/:name/revoke` (Platform operation
  `extensions.revoke-permissions`) revokes the revision's grant, audits it and bumps the grant epoch
  every replica reads each second, so caches see it within 5 seconds: each replica refuses the
  revoked keys (handles close, registrations are withdrawn), and a revoked whole grant or a
  revoked server full access the remaining grant cannot run without unloads the extension until a
  new review. A review never restores a revoked key.
- **Personal storage consent.** Run `capybara bootstrap review` with the deployment UUID,
  keyring, storage configuration and approved private route used by the serving roles.
  Check the cleanup scope and alias separately from the extension permissions. The
  personal batch hash includes that scope. A fresh deployment can use the matching
  preseed. Existing consent cannot be replaced or restored by a preseed or key restore.
  To approve a replacement after draining the old configuration, use
  `capybara bootstrap approve --review-hash <hash> --cleanup-epoch <epoch>` with both
  values from a fresh review. A stale epoch cancels the entire transaction. The first
  installation cannot reserve cleanup until the host records the migration receipt
  for the exact reviewed archive.
  If a whole grant was revoked before that receipt or you are upgrading an enabled
  storage release, the CLI may report that multipart cleanup remains disabled. This
  approval advances the reviewed grant and deployment profile without authorizing
  cleanup. Finish bootstrap and let the host record
  the exact migration, even for a package with no migrations. Run
  `capybara bootstrap review` again and repeat the approval command with the hash and
  current epoch from that review. A preseed or ordinary key restore cannot complete
  this second approval.
- **Replica agreement.** Use the same deployment UUID, current master key, resolved
  storage settings, secret sources and egress settings on the approval host and every
  serving role. A disagreement at startup can disable cleanup across the deployment
  even though the divergent process never gets a lease. Correct the configuration and
  review the current epoch before approving again. Personal multipart uploads require
  an enabled binding. An old upload cannot use a replacement approval.
  Before changing credentials or routes, withdraw cleanup, drain outstanding uploads
  and stop all serving roles. Wait for their leases to expire before approving the new
  configuration. Restart each role with the reviewed settings.
- **Personal storage revocation.** Read `GET /api/v1/admin/extension-permissions` as the
  super admin. To revoke the whole `object-store-s3` grant, send the entry's `revision`
  and numeric `grant.generation` as `generation` to the revoke route above. Omit `keys`.
  Whole revocation can leave a separate cleanup binding for uploads already in progress.
  Read inventory again after revocation, even if the epoch appears unchanged.
  When the top-level `storageCleanup` is present, copy its `revision`, `generation` and
  entire `cleanup` object into a fresh request to that same route. Preserve the decimal
  strings in `cleanup.epoch` and `cleanup.profileGeneration`.
  - To cancel only cleanup consent, add `"cleanupOnly": true` and omit `keys`. This works
    for public and private bindings, including pending first installation.
  - To withdraw the bound private alias, add only the single key
    `permissions.net.privateendpoints:<alias>` in `keys`. Use the exact alias in
    `cleanup.alias`. This also withdraws the key from a live grant. A historical
    withdrawal leaves the revoked grant closed.
  - On HTTP 409, reread inventory and review the new binding before deciding again.
    A successful response reports `cleanup.fenced`, the new epoch and `cleanup.drain`.
    `drained` means no tracked reservations remain through the withdrawn epoch,
    including earlier epochs. A later upload does not affect that historical check.
    `pending` includes expired reservations awaiting release. `unknown` means
    completion could not be established. Check the object store separately for
    incomplete multipart uploads, including those from earlier epochs.
- **Changing storage settings or credentials.** The same drain checks apply with
  or without a version upgrade. Quiesce uploads and explicitly withdraw cleanup
  with `cleanupOnly` on the old release. Record the epoch from the request and
  the new epoch from the response. Keep the original settings and an admin API
  replica available until you have verified the drain. Coordinate with other
  admins to prevent concurrent changes.
  - **Before saving or clearing any PostgreSQL settings**, use a read-only
    connection to the primary to check all epochs in one snapshot.

    ```sql
    SELECT p.epoch, p.withdrawn_epoch, p.state, p.unknown_through,
           (SELECT count(*) FROM capybara.extension_storage_cleanup_attempts) AS outstanding
    FROM capybara.extension_storage_cleanup_policy AS p
    WHERE p.singleton;
    ```

    Require exactly one disabled row. Match `withdrawn_epoch` to the request
    epoch and `epoch` to the response epoch. Require `unknown_through` strictly
    below `withdrawn_epoch` and `outstanding = 0`. Missing evidence, a changed
    epoch or any remaining row blocks rotation. A deadline never proves release.
  - For `pending`, let the original owners finish and release their reservations.
    Repeat the read-only check. Do not repeat withdrawal on a disabled binding.
    Approval rechecks the drain under lock.
  - For `unknown`, a lost owner or automatic disablement, pause rotation. Stop
    divergent replicas and reconcile outstanding uploads at the store. If the
    original settings and credentials are still safe, explicitly reapprove that
    exact configuration on the original installed release using a fresh bootstrap
    review hash and current epoch. Reapproval alone leaves old reservations in
    place. Normal upload admissions can sweep expired rows in bounded batches.
    Let those uploads finish, quiesce again and verify zero outstanding rows
    before withdrawing the new binding with fresh inventory. Repeat the full
    check above. Swept epochs remain unconfirmed and their handles stay invalid.
    If the original settings cannot be verified or uploads remain unaccounted
    for, keep rotation blocked. Never edit tracking rows or epochs by hand.
  - After verification, save or clear the PostgreSQL settings through the admin
    API with uploads still quiesced. Each committed configuration change advances
    the epoch. Pure configuration writes preserve the original withdrawal.
    Grant, installation or profile changes and bulk resets invalidate that proof.
    Read inventory again and repeat the check against the latest epoch and the
    same withdrawal before stopping the last admin API replica. If settings were
    changed prematurely, restore the exact previous stored and startup settings
    while that API remains available and follow the recovery procedure above.
    Stop all replicas and wait for profile leases to clear. Review again after
    the last write, even if the values were restored.
  - For a same-version change after drain, run `capybara bootstrap review` with
    the new settings and `capybara bootstrap approve --review-hash <hash>
    --cleanup-epoch <epoch>` using that review. Start only matching replicas.
- **Upgrading while rotating storage credentials.** Complete the withdrawal and
  drain above before changing the pin.
  1. With the new pin and exact target settings, run `capybara bootstrap review`.
     Use its hash and epoch with `capybara bootstrap approve --review-hash <hash>
     --cleanup-epoch <epoch>`. A deferred result records the target configuration
     for migration while preserving the previous archive's receipt. Multipart
     reservations remain disabled.
  2. Run `capybara bootstrap` and start the host with those same settings. If startup
     rejects a replica, correct its credentials, route and bucket to match the target.
     If the new grant was revoked before migration, repeat the review and explicit
     approval with the same target settings. Never edit migration receipts.
  3. Once the host has recorded the target archive's migration, run
     `capybara bootstrap review` again and explicitly approve cleanup with its
     current hash and epoch. The old credentials cannot complete this approval.
- **Reading state.** `GET /api/v1/admin/extension-permissions` (Platform operation
  `extensions.permission-inventory`) lists every revision with its grant status and decision;
  `GET /api/v1/admin/extension-isolation` (`extensions.isolation-status`) shows each live
  replica's supervisor state and its first failed check (guard reachability, Engine runtime,
  image, PostgreSQL socket), the plugins a failing supervisor pauses and the private endpoint
  gaps. Org admins see a full-access disclosure (realms and reasons) on the catalog items offered
  to their org whose approved revision runs with full access.
- **Org scope.** Platform operations and API tokens may only narrow a plugin's scope
  (`plugin.scope_widening_not_allowed`); widening is done in the admin console.
- **Private endpoints.** Extensions reach private hosts outside an org only through named
  `net.privateEndpoints` aliases (origin, path prefix, methods, plugins; see
  [docs/config.md](../config.md)). Admin health and the isolation status list the gaps: an installed
  plugin whose configured target `ctx.net` would not admit (a private host with no alias).
- **Development.** `extensionPermissions.autoApprove` grants everything at start (source `auto`,
  with a banner). It is refused in the official images and with `NODE_ENV=production`.

### Plugins and the catalog

Plugins that orgs install themselves (skills, connector templates, an extension, dependencies on
other plugins) go through the catalog:

- **Admin console:** Admin → Plugins → Import (`/admin/plugins/import`). Upload a `.tgz`, enter an npm package, or import a
  folder straight from a git repository (URL or `owner/repo`, an optional branch, tag or commit, and
  the plugin's path). Review the whole plugin once (source, content digest, npm provenance, extension
  permissions, skills, connector templates, dependencies), then confirm: that installs and
  enables its extension on the deployment (a version older than the deployed one is added to the
  catalog only). A new plugin defaults to scope 组织自选 (optional); the admin sets the scope (all
  orgs, optional, named orgs) afterwards on the plugin's page, with a preview of the orgs and agents
  affected. A direct git import creates no
  marketplace and tracks no updates; to follow a repo, add it as a marketplace.
- **Marketplaces:** Admin → Marketplaces adds either a `marketplace.json` URL (the http form, with
  optional mirrors) or a git repository (the git form: an https git URL, or `owner/repo` for GitHub,
  with an optional branch or tag; default the repository's default branch). A git marketplace reads
  `.capybara-plugin/marketplace.json` at the root, or treats a repository that is itself one plugin
  as a marketplace with one entry. Each refresh records the commit and is skipped when the commit is
  unchanged. All four source kinds import: npm and archive (verified against the manifest's
  integrity), `path` (read from the marketplace's own repository at its refreshed commit; git
  marketplaces only) and `git` (another repository, at a pinned commit or the head of a ref, recorded
  as "follows the branch"). The catalog version records the actual host, repository, path and commit.
  For a private repository, give the marketplace an access token: it is sent only to the
  marketplace URL's origin, never to other repositories or archive hosts.
- **Content changed at the same version:** when a repository moves on without a version bump, the
  marketplace's entries page shows "content changed at the same version". Importing it again records
  `<version>+git.<sha12>` (archives and npm: `+sha256.<12>`), and the version already imported is
  never overwritten. Org admins then upgrade their installs in place (Settings → Installed
  plugins → Upgrade), or roll a declarative plugin back to an older version. A plugin with an
  extension follows the deployment: importing the new version installs its extension on the
  deployment (the import's confirm always does); orgs can then upgrade only to the catalog version
  carrying that extension, and their installs show "upgrade pending" until they do.
- **npm provenance:** for npm sources, the review shows "built from `<repo>@<commit>` by `<workflow>`"
  from the registry's attestations when it has them, and "provenance not checked" otherwise
  (offline, or a registry without attestations). It is display only: signatures are not verified and
  nothing is refused for missing provenance.
- **Network rules for downloads:** every download whose URL comes from a marketplace or an admin
  (manifests, mirrors, archive and git sources, git imports) is https only, follows no redirects and
  may reach only public addresses; the connection is pinned to the address that was checked. Two
  settings change that:
  - `net.allowPrivateHosts` (default `[]`): hosts that may resolve to private addresses, for
    an internal GitLab, mirror or identity provider. It is the one list of internal hosts for every
    outbound request the kernel resolves itself: these downloads, npm registry downloads, OAuth
    requests (discovery, client registration, token endpoints) and git identity checks. List an internal DNS name **by name**
    (`CAPYBARA_NET__ALLOW_PRIVATE_HOSTS='["gitlab.corp.example"]'`). IP addresses and CIDRs
    (`10.20.0.0/16`) match only URLs that use an IP literal (`https://10.20.0.5/…`), never a DNS name
    that resolves into the range. Link-local and cloud metadata addresses (`169.254.0.0/16`,
    `fe80::/10`) are always refused, and very broad prefixes (shorter than /8 for IPv4, /16 for IPv6)
    are rejected as invalid config. The configured `packages.npmRegistry` is trusted as configured, so an
    internal npm mirror needs no entry.
  - `marketplaces.allowedHosts` (default `[]`, unrestricted): the hosts marketplace entries may
    download git and archive sources from (hostnames or IP addresses, no scheme or port). Entries on
    other hosts show as not importable. A direct git import by an admin is not limited by it.

  **Egress proxy.** Set `net.httpsProxy` (`CAPYBARA_NET__HTTPS_PROXY=http://user:password@proxy.internal:3128`;
  `http://` or `https://`, credentials optional) to send marketplace, mirror, archive and git
  downloads, npm registry downloads (packages, provenance, the bootstrap download) and OAuth
  requests (discovery, client registration, token endpoints) through an HTTP(S) proxy. The kernel tunnels each https download with `CONNECT` and does
  TLS to the target itself (the certificate is still checked for the target's hostname); credentials
  in the URL go out as Basic `Proxy-Authorization` and never appear in logs or errors. The standard
  `HTTPS_PROXY` / `NODE_USE_ENV_PROXY` variables are not read. With a proxy:
  - By default the kernel resolves the target locally before each CONNECT and refuses any
    private, reserved, loopback or link-local answer. Ordinary CONNECT requests carry the hostname, so
    configure the proxy to deny private and metadata addresses on its own DNS answers as well.
    Hosts granted by `net.allowPrivateHosts` (or an organization's equivalent host grants for
    `ctx.net`) and reviewed private endpoint aliases go direct with local checks and pinning.
  - **Lark bots** and other reviewed public-only sockets require a proxy that accepts CONNECT
    to a locally checked IP address. The gateway keeps the reviewed hostname for TLS and the
    WebSocket handshake. These sockets refuse proxied routes with `net.proxyResolvesNames` enabled.
    If the connection reports `socket_address_unpinned`, [configure webhook inbound](#webhook-optional)
    and switch the connection's **Inbound mode** to **Webhook**. Register the webhook URL for
    both events and card callbacks in Lark.
  - `net.noProxy` (default `[]`; e.g. `CAPYBARA_NET__NO_PROXY='["gitlab.corp.example"]'`) lists
    hostnames or IPs that go direct (an entry also matches its subdomains). Those are resolved locally
    and pinned as above, so an internal host listed there also needs `net.allowPrivateHosts`.
    Loopback hosts never use the proxy.
  - npm registry downloads (`packages.npmRegistry`) use the proxy too; an internal https registry
    goes in `net.noProxy` (its origin is trusted, so it needs no `net.allowPrivateHosts`
    entry). An `http://` registry is fetched directly.

  A fake-IP resolver returning `198.18.0.0/15` causes local checks to fail. Give the kernel
  real DNS or, **only when the proxy enforces private-address denial**, set
  `net.proxyResolvesNames: true` (`CAPYBARA_NET__PROXY_RESOLVES_NAMES=true`) and restart.
  This platform-only option defaults to false. Enabling it skips local DNS and delegates SSRF
  protection for proxied hostnames to the proxy. IP literals and direct routes remain checked.
- **CLI**, inside a running kernel container:

  ```bash
  docker compose exec api node /app/bin/capybara.mjs plugins import npm:@acme/plugin-crm
  docker compose exec api node /app/bin/capybara.mjs plugins import 'git:https://gitlab.corp.example/tools/plugins.git#main:plugins/crm'
  docker compose exec api node /app/bin/capybara.mjs plugins list
  ```

  `plugins import` shows the same review and asks before confirming (`--yes` skips the question).
  The git target is `git:<url>[#<ref>][:<path>]` (a branch, tag or 40-hex commit; the plugin's folder
  in the repository) and follows the same network rules. The CLI git import takes no access token,
  so it reads only public repositories (or internal ones that need no credentials); import a private
  repository from the admin console through a marketplace with a token.
  A plugin with skills or connector templates stores files in object storage, so the CLI needs an
  object-store extension that is installed and enabled (the bootstrap `object-store-s3`) or
  config-declared, approved and configured, and whose migrations, if any, have run; otherwise it
  refuses with `storage.unavailable` and you import in the admin console.
  The CLI loads no connector extensions, so a connector template is checked only statically there
  unless its connector comes with the plugin; orgs' installs check it against the loaded connector.
- **Packages in the pre-0.1.0 format** are refused with a message asking to repack them with
  `capybara-plugin pack` (`pnpm pack-plugin <dir>` in a core checkout).


### Supervised third-party extensions

#### Deployment checklist

The points below are easy to get wrong when isolation is turned on. Each one links to its
details; the same list applies on [Kubernetes](#isolated-extensions-on-kubernetes).

- **Extension login connection limit.** Set `db.extensionConnectionLimit` (each extension login's
  `CONNECTION LIMIT`) to at least `replicas × extensionHost.capacity.backendsPerLogin +
  db.extensionPoolMax + 3`. The 3 are the migration, the relay and a credential rotation's probe.
  Count every kernel replica that serves isolated extensions (`api`, `worker`, `gateway`). A replica
  warns at its first isolated start when its own share alone does not fit; nothing warns when the
  replicas together exceed the limit, so recompute it when you scale out. See
  [Sizing the extension logins](#configure-the-engine-and-runtime).
- **The guard's node budget.** One Engine guard serves every kernel replica on its node and sizes
  itself from the Engine's `MemTotal` and `NCPU`: by default half of the host's memory goes to
  sandboxes (`EXTENSION_ENGINE_SANDBOX_BUDGET`). That is right only when the Engine runs nothing
  else. When other workloads share the node, set the budget explicitly (a size such as `8GiB`, or
  a percentage), and set `EXTENSION_ENGINE_MAX_SANDBOXES` and
  `EXTENSION_ENGINE_MAX_CONCURRENT_LAUNCHES` if the derived values don't fit. See
  [Engine guard capacity](#engine-guard-capacity).
- **Client addresses.** Extension routes count public callers by the kernel's client address, so
  `http.trustProxy` must name exactly the hops in front of `api`: `1` when only `web` reaches it,
  a list of the proxies' addresses when anything else does (for example an ingress serving extension
  routes). A wrong value gives all clients one shared quota or lets a client pick its own address.
  See [Roles and scaling](#roles-and-scaling).
- **Two origins.** Browsers sign in to `web`'s origin (`CAPYBARA_PUBLIC_URL`); extension routes
  (`/plugins/<name>/…`) live on the kernel and are never served on that origin. Embed pages and
  `embed` routes (paths under `/ui/`) go through `web`'s sandboxed `/plugin-ui` proxy. To expose
  the other extension routes (`public` webhooks and pages, `member` and `admin` routes called with
  a personal API token), give the kernel's `/plugins/` its own origin, for example
  `https://ext.capybara.example.com`, route only `/plugins/` there (pass `Upgrade` for WebSocket
  routes), and list that proxy in `http.trustProxy`. See
  [HTTPS, the public URL and cookies](#https-the-public-url-and-cookies).
- **Shared paths.** `extensionHost.isolation.socketDir` is the guard's `stage` directory at the
  same absolute path in the kernel and the guard. `extensionHost.isolation.postgresSocket` is
  optional: when set, it is a PostgreSQL Unix socket the kernel process can open; unset, the
  multiplexer uses TCP with `sslmode=verify-full` on `db.url`. See
  [Configure the Engine and runtime](#configure-the-engine-and-runtime).

#### Host preflight

Before enabling isolation, verify the host prerequisites.

- Linux cgroup v2 with CPU quota and period, memory, swap and PID limits, and the built-in
  seccomp profile.
  On cgroup v2 with the systemd driver, affected runc releases including 1.1.x omit an explicit
  zero swap limit from the scope. The Engine guard requests one byte of swap at creation so systemd
  retains the limit. Linux rounds it down to zero pages, which the sandbox entry still requires.
  See [opencontainers/cgroups#74](https://github.com/opencontainers/cgroups/issues/74).
- A dedicated rootful Docker Engine with user namespace remapping (`userns-remap`). Use a
  root-owned (UID 0) Unix socket with a non-zero group ID accessible to the guard; rootless
  Docker Engines with non-root sockets are unsupported because the guard and peer probe verify
  UID 0 on the socket.
- An enforced quota for the guard state directory, or a separate, size-bounded filesystem
  dedicated to it. The state directory's `stage` and `binds` must share a mount.
- Dedicated PostgreSQL roles and the official `capybara-extension-runtime` image from the same
  core release as the serving images.

Deployments that use only trusted revisions can leave the isolation profile off. When
considering promotion, run the read-only host precheck directly on the **Docker host** (not
inside a container: a container shares the kernel but cannot see the host's cgroup view, Docker
contexts, dedicated Engine socket, or state directory mount).

On a host checkout (with Node and `pnpm`), run:

```sh
sudo pnpm capybara doctor isolation --compose-dir /opt/capybara
```

On a production host without Node or a checkout, fetch the release tag's
[`docker/isolation-host/setup.sh`](../../docker/isolation-host/README.md) directly (the same
command the platform admin console's isolation card copies):

```sh
curl -fsSL https://raw.githubusercontent.com/capybara-hq/core/v<version>/docker/isolation-host/setup.sh -o capybara-isolation-setup.sh && \
  sudo bash capybara-isolation-setup.sh precheck --compose-dir /opt/capybara
```

`capybara doctor isolation` runs `bash docker/isolation-host/setup.sh precheck` and forwards its
options (for example `--compose-dir`, `--pg-socket`, `--pg-container`, `--bundled-postgres`,
`--state-mount`, `--data-root`, or `--any-os` on a systemd Linux outside the RHEL 8 family). Run
inside a container, it detects that and prints the standalone host command above instead of
guessing. `precheck` is read-only and reports each item as `ok`, `todo`, `warn`, or `BLOCK`
(exit `0` ready, `1` changes needed, `2` blocked): Linux cgroup v2 and controllers, dedicated
Engine socket GID and runtime requirements (separate daemon ID from the Compose Engine, Linux,
cgroup v2, CPU quota/period, memory, swap, PIDs, built-in seccomp, and `userns-remap`), state directory mount and shared `stage`/`binds` mount, runtime image OS and
volumes, database split roles, and reboot impact.

Confirm the state directory is on the dedicated mount or record its enforced quota hard
limit using the filesystem's quota tools. Verify the mount for `stage` and `binds` after
provisioning them, and run `setup.sh preflight` once the dedicated Engine and runtime image are
installed to probe a real sandbox. Use the release's tagged Compose files after the host checks
pass.

#### Prepare a RHEL 8 or Anolis OS 8 host

[`docker/isolation-host/setup.sh`](../../docker/isolation-host/README.md) prepares a Compose host in
the RHEL 8 family (Anolis OS 8, Rocky Linux 8, AlmaLinux 8; kernel 4.18) in idempotent phases:
cgroup v2 through `grubby` and one reboot, a size-bounded loop state filesystem, the dedicated
`userns-remap` Engine with its own bridge, data root and sandbox slice, the release's runtime
image, and the guard and HAProxy overlay with the `extensionHost.isolation` settings for the
serving roles. It leaves the default Engine's configuration, networks and containers alone and
adds only the guard and HAProxy there. `precheck` runs read-only and reports
what is missing, including the reboot's impact on the host's other services and containers.
`preflight` runs the checks above plus a real probe sandbox. `compose` stages the overlay
without touching `.env`; `compose --activate` arms it for the window. Every change phase
accepts `--dry-run`, and each has a rollback. The guide lists what the reboot affects, what to verify
after it, and the rollback order.

#### Configure the Engine and runtime

The Release workflow normally publishes missing runtime tags automatically. If GHCR denies
the initial package lookup, run the Release workflow on `main` with `dry_run: false`. Ensure
the package is public and grants the core repository Actions write access.

With the operator's separate Engine access, pull the release image onto the dedicated Engine by
the reviewed manifest digest and inspect the local image ID for that Engine's architecture.
Set `CAPYBARA_VERSION` to the release version and `CAPYBARA_EXTENSION_RUNTIME_IMAGE_ID` to that
local `sha256:…` image ID. Set `CAPYBARA_EXTENSION_GUARD_DIGEST` to the reviewed image index
digest as 64 lower-case hex characters. Compose requires this value and adds the literal
`@sha256:` prefix.

Place the release's `compose.extension-isolation.yaml` next to `compose.yaml` and copy the same
release's `extension-engine-proxy/haproxy.cfg` into the `extension-engine-proxy/` subdirectory.
Use the `extension-isolation` profile. Compose mounts that file into the read-only proxy. Only the
guard mounts the dedicated Engine's socket directory.

Put the dedicated Engine's Unix socket `engine.sock` in a dedicated subdirectory that contains
nothing else (for example `/run/capybara-isolation-engine/socket/engine.sock`, with mode `0750`
owned by `root:<engine-group>`, keeping `exec-root` and `pidfile` in the parent directory). Never
mount `/run`, `/var/run`, or a parent directory containing `exec/` or `dockerd.pid`. Configure the
dedicated Engine's systemd unit with `RuntimeDirectory=capybara-isolation-engine`,
`RuntimeDirectoryPreserve=yes`, `Before=docker.service`, and
`ExecStartPre=/usr/bin/install -d -m 0750 -o 0 -g <engine-group> /run/capybara-isolation-engine/socket`
so the directory inode survives Engine restarts and the running guard recovers automatically without
being restarted.

Set `CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR` to that dedicated host socket directory (for example
`/run/capybara-isolation-engine/socket`) and `CAPYBARA_EXTENSION_ENGINE_SOCKET_GID` to its non-zero
numeric group. Compose mounts the directory read-only at `/run/extension-engine` with
`create_host_path: false`, and the guard connects to `/run/extension-engine/engine.sock`, verifies
at startup that the directory holds only `engine.sock`, and re-verifies socket type, root owner,
GID and non-world-writable permissions before every Engine connection. Start the
`extension-engine-proxy` service. The proxy publishes no host port. The device sandbox proxy
remains a separate service on its own network.

**Upgrading from `CAPYBARA_EXTENSION_ENGINE_SOCKET`:** the overlay does not silently fall back to
the removed `CAPYBARA_EXTENSION_ENGINE_SOCKET` variable (an unset
`CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR` fails Compose config parsing explicitly). Cross-version
upgrades and binary rollbacks must follow the promotion/rollback gates in
[docs/deploy/release.md](release.md#promotion-and-rollback-gates) (fencing, `init`, canaries, and
schema/policy checks); switching or restoring the socket mount alone is not a cross-version
rollback.

1. **Back up as one matched set:** `/opt/capybara/.env`, `/opt/capybara/.env.isolation`,
   `/opt/capybara/compose*.yaml`, `/opt/capybara/extension-engine-proxy/haproxy.cfg`,
   `/etc/capybara-isolation/daemon.json`, `/etc/capybara-isolation/runtime.env`,
   `/etc/capybara-isolation/compose.env`, and
   `/etc/systemd/system/capybara-isolation-engine.service`.
2. **Pre-pull images before the window:** pull the target release images on the default Engine
   from `/opt/capybara` (passing the target `CAPYBARA_VERSION` and guard digest, or explicit
   `docker pull` for the serving and guard images). Note that `setup.sh runtime` pulls
   `capybara-extension-runtime` on the dedicated Engine unless `--image-source default` is passed.
3. **Enter the maintenance window.** Isolated extensions are unavailable from the Engine restart
   onto `/run/capybara-isolation-engine/socket/engine.sock` until the updated
   `extension-engine-guard` and `extension-engine-proxy` are recreated and verified.
4. **Switch the dedicated Engine and runtime:**
   - Managed host (`S=/path/to/core/docker/isolation-host/setup.sh`, using either
     `PG="--pg-socket ... --pg-container ..."` for external PostgreSQL or `PG="--bundled-postgres"`
     for bundled PostgreSQL): update `CAPYBARA_VERSION` in `/opt/capybara/.env`, remove any
     unmanaged `CAPYBARA_EXTENSION_ENGINE_SOCKET` line outside the managed block, then run
     `sudo bash "$S" engine --compose-dir /opt/capybara $PG` (refuses before changing anything if
     release files, version, or PostgreSQL checks fail; safe to re-run after an interruption) and
     `sudo bash "$S" runtime --runtime-digest <digest> --compose-dir /opt/capybara`.
   - Manual host: update your dedicated Engine's `daemon.json` `hosts` to
     `unix:///run/capybara-isolation-engine/socket/engine.sock`; in your Engine's systemd unit
     verify `RuntimeDirectory=`, `Before=docker.service`, `RuntimeDirectoryPreserve=yes`, and
     `ExecStartPre=/usr/bin/install -d -m 0750 -o 0 -g <engine-group> /run/capybara-isolation-engine/socket`
     (directory `0750`, socket `0660`), **remove any old `ExecStartPost=` workaround**, reload
     systemd, restart the dedicated Engine, pull/load the target runtime image onto it, and
     inspect its local image ID with
     `docker --host unix:///run/capybara-isolation-engine/socket/engine.sock image inspect --format '{{.Id}}' <image>`.
5. **Update Compose, recreate, and verify:**
   - Managed host: run `sudo bash "$S" compose --compose-dir /opt/capybara $PG --activate` (omit
     `--activate` if not activated yet; adds `CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR` to `.env`
     before replacing overlays so interrupted reruns stay parseable), run
     `(cd /opt/capybara && docker compose up -d)` following
     [release.md](release.md#promotion-and-rollback-gates), then run
     `sudo bash "$S" preflight --compose-dir /opt/capybara`.
   - Manual host: copy the new `compose.extension-isolation.yaml` and
     `extension-engine-proxy/haproxy.cfg`, replace `CAPYBARA_EXTENSION_ENGINE_SOCKET` in `.env`
     with `CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=/run/capybara-isolation-engine/socket` (plus the
     target version, guard digest, and runtime image ID), recreate the guard, proxy, and serving
     roles passing the same `-f` and `--profile` flags used originally, and check `/readyz`.

**Rolling back to the previous isolation setup (without `--purge`):** first confirm binary
rollback safety per [release.md](release.md#promotion-and-rollback-gates) (restoring the mount
alone does not undo schema or policy changes). Restore the entire backed-up set together
(systemd unit, `daemon.json`, `runtime.env`, `compose.env`, `compose*.yaml`, `haproxy.cfg`,
`.env`, and `.env.isolation`), run `systemctl daemon-reload && systemctl restart <engine-unit>`,
confirm the previous runtime image ID is still present on the dedicated Engine, recreate the
guard, proxy, and serving roles (using explicit `-f`/`--env-file`/`--profile` flags if unactivated
or started manually with them), and run the previous release's preflight. Full checklist:
[docker/isolation-host/README.md](../../docker/isolation-host/README.md#rollback).

Set `CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY` to a short, canonical, guard-owned host
directory, with `stage` and `binds` on a single filesystem. Provision the parent and `binds`
as guard-owned mode 0755. The guard runs as UID and GID 10002. Provision `stage` as guard-owned,
group 10001 and mode 0770. The overlay mounts only `stage` into the kernel roles at its host
path. Verify the effective IDs and group access under the Docker daemon's namespace mapping. The dedicated daemon must traverse the
bind directories. Keep all ancestor directories immutable to the kernel identity.

Set these fields on the serving roles through the deployment override.

- `extensionHost.isolation.engineUrl` is the private HTTP origin `http://extension-engine-proxy:2375`.
- `extensionHost.isolation.image` is the same immutable image ID the guard uses.
- `extensionHost.isolation.socketDir` is the absolute path of `stage`. The kernel places a
  short-lived package archive and the private per-lane PostgreSQL socket in this directory.
- `extensionHost.isolation.postgresSocket` is the upstream PostgreSQL Unix socket on the same
  database as the dedicated logins. The kernel verifies that database and mounts only its
  per-lane socket of the PostgreSQL multiplexer into each workload. It is optional: leave it unset
  when PostgreSQL has no socket the kernel can reach (managed PostgreSQL such as RDS or Cloud SQL).
  The multiplexer then connects over TCP to the host and port of `db.url`, always with TLS and full
  verification: set `sslmode=verify-full&sslrootcert=/path/ca.pem` on `db.url`. Any other
  `sslmode` refuses isolated starts, and the isolation status names the setting to change; an
  unreadable `sslrootcert` does too. Cancel requests go over TLS as well, and a cancel PostgreSQL
  has not confirmed within 3 seconds (1 second over a socket) destroys its backend
  (`capybara.isolation.pg_cancel_unconfirmed`). Workloads still get only their per-lane socket.
  - **The CA bundle.** Without `sslrootcert`, or with `sslrootcert=system`, the kernel verifies
    against Node's built-in Mozilla CA bundle: not libpq's `~/.postgresql/root.crt`, and not the
    operating system's store. Managed databases whose certificates come from a private CA (RDS,
    Cloud SQL, Azure) are not in that bundle and are refused: name the provider's CA file in
    `sslrootcert` explicitly.
  - **CA rotation.** The kernel reads `sslrootcert` when a revision starts. When a server
    certificate later fails verification, it reads the file again once if the file changed since
    (time, size or inode), and tries that connection once more with the new bundle, which then
    serves every later connection; if the file did not change, cannot be read, or the new bundle
    does not verify either, the login is refused as before (`upstream_tls_refused`). During a
    rotation, put the old and the new CA in the file together, as one PEM bundle, before the
    server switches certificates, and remove the old CA only after it switched: connections the
    server still opens with the old certificate keep verifying, and new ones verify once it
    presents the new one.
- `extensionHost.dir` is a per-replica cache private to the kernel. The guard only
  sees the staged transport files. The runtime sees the guarded package snapshot read-only.

For a local declaration, set `extensions` to the intentionally packaged `.tgz` paths or file URLs.
The kernel captures the archive bytes and stages reviewed files in its digest-addressed package cache.

Isolated extensions run on their dedicated database login. The sandbox
never holds that login's password. Each replica runs one PostgreSQL multiplexer per isolated
extension login, in the kernel process: each lane gets its own socket from it, and each child
connection authenticates with a single-use lease token the kernel issues for one invocation (the
connection serves only that invocation and closes when it ends). The multiplexer logs in to
PostgreSQL by SCRAM-SHA-256 with the sealed password, following rotations (without channel binding: a server
that offers only `SCRAM-SHA-256-PLUS` is refused). The upstream must ask for SCRAM-SHA-256; the multiplexer refuses trust, password, MD5 and other methods, and verifiers
above 16384 iterations (each refusal is a warning naming the plugin and the reason).

The multiplexer pools transactions: each client transaction borrows one of the login's backends
and returns it idle. Before the transaction's first statement the kernel runs `DISCARD ALL` and
sets the org scope (`capybara.org_id`, `capybara.scope`, `capybara.rls`) and the plugin's search
path, so nothing a previous transaction left survives; a backend whose preparation fails is
destroyed. Transaction pooling refuses what would outlive a transaction, each with an SQLSTATE and
a hint: named prepared statements and portals, the function call protocol, `COPY`, `LISTEN`,
session `SET` / `RESET`, `DISCARD`, SQL `PREPARE`, cursors `WITH HOLD`, session advisory locks
(use `ctx.lock` or `pg_advisory_xact_lock`) and writes to the kernel's `capybara.*` settings. Use
`SET LOCAL` inside a transaction instead of session settings. The multiplexer cancels a transaction
held past the login's `db.extensionStatementTimeoutMs`, or idle in a transaction past
`db.extensionIdleTransactionTimeoutMs`. The org scope is the authoritative default of every
transaction, not a boundary between the tenants of one extension: its login owns its schema.

**Kernel memory for isolated results.** Two fixed budgets bound what isolated extensions make a
replica hold, whatever the capacity presets: the PostgreSQL multiplexer's client input (below,
256 MiB) and the codec result sinks (256 MiB: the pages isolated `web-fetch@1` providers send,
each up to 8 MiB). Past the sink budget a fetch fails as unavailable and the replica logs
`isolated codec result sink budget exhausted` once per fetch, with the plugin and org. Neither is
configurable yet; plan for about three times the sink budget at peak (pages are joined and
decoded before they are released).

**Sizing the extension logins.** Each replica opens at most
`extensionHost.capacity.backendsPerLogin` backends per isolated extension login (presets: dev 2,
standard 4, large 8; an idle backend closes after `backendIdleMs`), however many lanes and orgs it
serves; its lanes hold at most 64 MiB of client input each and 256 MiB together in the kernel (past
that, connections stop reading until it drains). During an upgrade the draining revision and its successor share that number: the successor
is served first (the old revision's idle backends close to make room), so an upgrade needs no
headroom beyond it. Set `db.extensionConnectionLimit` (each login's `CONNECTION LIMIT`) to at least
`replicas × backendsPerLogin + db.extensionPoolMax + 3`: the in-process pool, the migration, the
relay, and the probe a credential rotation's recovery opens (it ends before the multiplexer's new
login, but PostgreSQL may still count it while the backend exits). A replica warns at its first isolated start when its own share alone does not fit. Size
PostgreSQL's `max_connections` as the kernel pools (`db.poolMax` per replica and the role pools)
plus that limit for each extension login with database access. Extensions that declare no
database access open no backends. Without a healthy supervisor or a verified dedicated
database identity it remains unavailable too. The bundled bootstrap pins and verified official marketplace packages run through
the existing trusted path. An approved policy remains required even when its extension cannot
activate. A newly enabled policy denies protected calls during the extension's cold isolated
start and continues denying if admission refuses the isolated revision. An Engine outage, missing
image or failed sandbox registration marks a configured extension failed and schedules it for
retry on reconciliation. A refused declaration still fails startup.

Each replica caches broker grants by running instance and org. A cold grant checks PostgreSQL.
Effective config is resolved separately for each call. Replacement and revocation fence in-flight
broker work on replicas that receive the change and retire affected lanes, their lease tokens
and their database connections. Periodic reconciliation revalidates cached grants, including idle ones.

#### Engine API policy

The HAProxy frontend admits the versioned HTTP methods and paths below. The guard checks request
parameters, constructs the fixed sandbox create request and verifies Engine ownership before
container operations. The guard validates the stage archive digest, unpacks it into its own
filesystem subtree and atomically publishes the digest directory. It moves the named PostgreSQL
socket into a private lane directory. The socket retains its owner and connect permissions.
The guard owns the directory entry, so the kernel cannot replace the bind source.
The guard rechecks type, ownership and canonical paths before create and immediately before start. It limits each
archive to 64 MiB compressed and 96 MiB unpacked, and admits launches within the node capacity
below. A saturated guard returns an unavailable response while existing containers can still
attach and stop. The supervisor keeps a private process capability. Its digest lives in
the container labels so a guard restart preserves ownership checks. The Engine socket is local
to the guard, and the dedicated Engine runs extension workloads only.

| Engine API v1.44 operation | Proxy policy |
| --- | --- |
| `GET /info`, `GET /images/<image>/json` | Allow the daemon capability probe and inspection of the configured image ID or digest. |
| `GET /containers/json` | Require `all=true`, the `com.capybara.extension-sandbox=1` label filter, and the `exited` and `dead` status filters. |
| `POST /containers/create` | Require a generated `capybara-extension-<uuid>` name, archive digest, supervisor incarnation, sandbox class (`standard`, `stream` or `control`), launch priority (`demand` or `prewarm`) and optional PostgreSQL port. The guard accepts only that bounded JSON shape. It builds the fixed request with the pinned image, UID, entrypoint, security settings, the class's resources, and read-only non-recursive binds from its protected vault. The guard creates and starts the container before returning its ID. |
| `GET /capybara/budget` | The guard's own route, not an Engine operation: the node budget as the calling supervisor sees it (see below). |
| `DELETE /capybara/sessions/<incarnation>` | End the authenticated supervisor’s session after lane teardown. This guard-only operation marks its confirmed launches for inspection and never calls Engine delete. |
| `POST /containers/<id>/attach` | Require a private attach upgrade with the exact stream query and an ID owned by that supervisor. |
| `DELETE /containers/<id>` | Permit `force=true&v=true` only for the requesting supervisor's own sandbox ID or the generated name if the create response was lost. Allow `v=true` without force for labelled terminal sandboxes during startup cleanup. |

#### Engine guard capacity

One guard serves every kernel replica on its node. Its limits come from the node: at startup it
reads `MemTotal` and `NCPU` from its Engine's `/info`, and computes every value below that its
environment leaves unset. An invalid value stops the guard with the variable named.

| Guard environment variable | Default | Meaning |
| --- | --- | --- |
| `EXTENSION_ENGINE_SANDBOX_BUDGET` | `50%` | Memory for sandboxes: a percentage of `MemTotal` (10–90%) or a size (`8GiB`, `6144MiB`), at most `MemTotal`. |
| `EXTENSION_ENGINE_MAX_SANDBOXES` | budget ÷ the `standard` memory, at most 4,096 | Live sandboxes on the node. |
| `EXTENSION_ENGINE_MAX_CONCURRENT_LAUNCHES` | 2 × `NCPU`, from 2 to 8 | Sandbox launches in progress at once (at most 64). |
| `EXTENSION_ENGINE_<CLASS>_MEMORY` | `standard` and `control` 192 MiB, `stream` 384 MiB | Memory limit of a sandbox of the class: 64 MiB to a quarter of the budget. |
| `EXTENSION_ENGINE_<CLASS>_CPUS` | `standard` and `control` 0.5, `stream` 1.0 | CPU limit of a sandbox of the class: 0.1 to `NCPU`. |

With `extensionHost.capacity.laneClass` set to `auto`, an isolated serving lane uses
`stream` if the extension provides a `channel` or `model-provider` point and `standard`
otherwise. Streaming a response or processing a large file does not change the class.
Only points admitted for isolation can run this way. Set the same field to
`standard` or `stream` to force that class for all serving lanes. Non-serving lanes always use `control`.

Replace `<CLASS>` with `STANDARD`, `STREAM` or `CONTROL` in the guard environment.
For example, set `EXTENSION_ENGINE_STREAM_MEMORY=512MiB` and
`EXTENSION_ENGINE_STREAM_CPUS=1.25` on a node with at least a 2 GiB sandbox budget
and two CPUs. CPU values accept up to two decimal places. Restart the guard to apply
changes to new sandboxes. Upgrade the guard and sandbox image together. The guard sets
the cgroup limits and passes the same limits and node bounds to PID 1. Missing or invalid
arguments or a looser cgroup limit stop startup before the worker runs.
PID 1 enforces the quarter-budget ceiling even for defaults. Allow at least 768 MiB
of sandbox budget for default standard or control lanes and 1536 MiB for default stream
lanes. On smaller budgets, lower the corresponding class memory before starting lanes.

`MemTotal` is the memory of the whole host. Docker reads it from `/proc/meminfo`, which is not
limited by a cgroup, so an Engine in a memory-limited container or pod still reports the full
host. On Kubernetes, other pods share the node: set `EXTENSION_ENGINE_SANDBOX_BUDGET` to the
node's allocatable memory minus its other workloads (or to the Engine's own limit). The default
suits a host whose Engine runs only extension sandboxes. Examples of the defaults: 4 vCPU and
15.1 GiB give a 7.55 GiB budget, 40 sandboxes and 8 launches; 8 GiB gives 21 sandboxes.

Admission reserves each sandbox's memory limit, not its live usage (measured `standard` sandboxes
use 73–80 MiB of their 192 MiB). The count limit is computed from the `standard` memory, and the
budget bounds the memory of every class, so a larger `control` or `stream` class is still held to
the budget.

Each live supervisor process is guaranteed `limit ÷ live supervisors` of both the count and the
memory; above that it is first come, first served. A supervisor is live while it holds a sandbox
or started a launch in the last 30 s. Reading the budget or attaching does not count. So an idle
replica keeps no share, and a busy replica can use the whole node. A supervisor from before a
kernel restart stops counting once its sandboxes are gone and 30 s have passed. At most 64 live
supervisors get a share (the earliest); later ones use what is left, first come.

Supervisors identify themselves by their owner header. The guard trusts every caller on its
internal network, which only the kernels on the node reach: keep the guard and its HAProxy off any
other network. For the same reason, `GET /capybara/budget` shows each caller the node's totals and
the number of live supervisors. These are the same deployment's figures, never another
supervisor's identity or usage.

A normal shutdown ends the supervisor's session after its lanes close. If Docker removed a
sandbox but the supervisor missed the removal acknowledgement, the guard can recover its
reservation. On a count or memory refusal, one shared pass inspects up to eight confirmed
container IDs from ended sessions past the 30-second floor. Only an Engine 404 releases a
reservation. A timeout, another error or an existing container keeps it. The guard writes
`sandbox_reservation_released` to stdout with the container ID, owner hash and reason.

A supervisor killed before it ends its session can leave reservations behind. Check
`unended.sandboxes` and `unended.reservedBytes` in `GET /capybara/budget` or the guard's
`sandbox_capacity_pressure` log. These totals include active supervisors too. Compare them
with the Engine's inventory of containers labelled `com.capybara.extension-sandbox=1`.
If reservations persist for absent containers, stop all supervisors on the node and verify
that none is serving. Allow at least 20 seconds after the last sandbox create for pending
launches to settle, then restart the guard to rebuild its reservations from the Engine
inventory before starting the supervisors again.

A launch that finds no free slot waits up to 5 s. Waiting `demand` launches go before `prewarm`
ones, the supervisor holding the fewest launches first. `prewarm` launches hold at most three
quarters of the slots, so a cold start is never blocked behind another replica's warm-up.

The wait queue holds at most 4 launches per slot, and each supervisor at most
`max(2, ceil(4 × slots ÷ live supervisors))` of them. A `demand` launch that finds the queue, or
its own share, full takes the place of a waiting `prewarm` launch, which is refused at once with
`launches`.

A launch whose caller closed its request is dropped. A waiting launch leaves the queue and frees
its reservation; a launch not yet created is skipped; a container created after the caller left
is removed at once.

A refusal is a 503 response `{ "code": "extension_sandbox_capacity", "kind", "limit", "message" }`:

| `kind` | Meaning | `limit` |
| --- | --- | --- |
| `launches` | No launch slot freed within the wait, the queue had no place for it, or a `demand` launch took its place. Transient. | Concurrent launches |
| `sandboxes` | The node's live sandbox count is reached (keeping other supervisors' shares). Lasts until sandboxes end. | Sandboxes |
| `budget` | The node's sandbox memory has no room for this class (keeping other supervisors' shares). Lasts until sandboxes end. | Bytes |

`GET /capybara/budget` reports the node and supervisor view: `memoryBytes`, `budgetBytes`,
`reservedBytes`, `sandboxes`, `maxSandboxes`, `liveOwners`, the caller's `owner` usage and
shares, `admits` per class, `launches` (`max`, `active`, `waiting`) and the class table. Each
kernel replica uses it for the `capybara_isolation_node_sandbox_bytes` gauge and to skip a
scale-up lane start (`capybara_isolation_rejections_total{reason="node_budget"}`) while the node
has no room; a group's first lane and crash replacements always go to the guard. After a
`sandboxes` or `budget` refusal, from the guard or from the reading, the replica starts no lane
for 1 s and reads the budget again.

Use the [Docker Engine v1.44 API reference](https://docs.docker.com/reference/api/engine/version/v1.44/)
for request shapes. Deny exec, image mutations, container updates, network and volume operations,
and all other endpoints. The device sandbox proxy shipped in Compose has its own API policy.

Run one Engine guard per state directory. Before accepting requests, the guard inventories all
labelled containers on the dedicated Engine, including stopped and created containers. It keeps
any matching sandbox name in the inventory and vaults modified within the last 20 seconds to
allow for an in-flight Engine create. It removes older orphan vaults, empty owner directories
and unreferenced staged archives older than one hour.

The guard exits before listening if the Engine inventory is unavailable or malformed, or if an
owner directory, vault or staged archive fails the filesystem validation. A symlink at any of
those paths is unsafe. The guard leaves the state directory intact for operator inspection.

The guard counts recovered vaults and pending launches against a limit of 256 per state
directory. A full vault returns HTTP 503 with a capacity error for new launches. Reusing a
reserved or busy name returns HTTP 409 so one launch cannot interfere with another launch or
delete. Attach and cleanup remain available at capacity. The state filesystem or quota still
bounds staged files and vault sizes.

The supervisor labels each sandbox with `com.capybara.extension-sandbox=1` and a process incarnation
in `com.capybara.extension-sandbox.owner`. On startup it removes labelled containers that Docker
reports as exited or dead, with a non-forced delete so the Engine refuses any container that has
started running since listing. A crash between create and start can leave a container in the
`created` state. The operator can remove it by full ID after confirming the labelled owner has
stopped. A live supervisor can own a `created` container while it attaches.

#### Linux resource smoke test

Use a disposable Linux Engine with the release's runtime image, guard and HAProxy configuration.
Set `engine_url` to the test proxy HTTP origin, `fixture_dir` to an absolute directory under
the guard's package root, and `image_id` to the local runtime image ID. The test needs no
PostgreSQL server or deployment credentials.

```sh
pnpm --filter @capybara-hq/kernel build
node docker/test/extension-resource-smoke.mjs \
  packages/kernel/dist/extensions/isolated "$engine_url" "$image_id" "$fixture_dir"
```

The test uses the real OCI runner and RPC transport. It checks cgroup CPU throttling, the cgroup
OOM kill during sustained allocation with swap disabled, and `EMFILE` at the per-process descriptor
limit, and per-request RPC overload. A separate extension must serve requests during each pressure
test and after it completes.

## IM channels: files

When an agent delivers a file in a conversation reached through an IM channel whose plugin implements
`sendFile`, the worker reads the file from object storage and uploads it to the chat as its own message.
Otherwise (or when the file is too big, empty or cannot be uploaded) the chat gets one text line pointing to
the web conversation (a link when `http.publicUrl` is set).

- `channels.fileMaxBytes` (default 20 MiB): the largest file sent natively, also bounded by the platform's own
  limit. `0` keeps files out of IM entirely: every file becomes a line pointing to the web.
- `channels.fileConcurrency` (default 4): uploads at once per process. A worker replica holds at most
  `fileConcurrency x fileMaxBytes` of file bytes in memory (80 MiB by default); size the worker for it before
  raising either value.
- Neither is hot, and both apply to every org: `fileConcurrency` is read once per process at startup,
  `fileMaxBytes` for each file as it is delivered.

## IM channels: inbound modes

Each channel connection (Slack, Lark) receives messages in one of two modes. You choose the mode per
connection in the web app (Channels → connection → Overview → Inbound mode), or with
`PATCH /api/v1/orgs/:orgId/channels/:connectionId` and `{"inboundMode": "webhook"}`.

### Long connection (default)

The gateway opens an outbound connection to the platform: Slack Socket Mode, or Lark's long
connection. You need no public address, so this works from an internal network. Slack needs the
connection's `appToken` (`xapp-...`) for Socket Mode.

### Webhook (optional)

The platform calls `POST <channels.webhookBaseUrl>/channels/webhook/<connectionId>` on a gateway
replica.

- **Public ingress to the gateway.** The route is served only by processes with the `gateway` role, on
  the kernel HTTP port (8080), and it is not under `/api`. In compose, uncomment the gateway's `ports`
  entry (`127.0.0.1:${CAPYBARA_GATEWAY_PORT:-8081}:8080`) and put an HTTPS proxy in front of it.
- **Proxy only the webhook path.** The ingress in front of the gateway should forward only
  `/channels/webhook/` and nothing else of the kernel HTTP port.
- **`channels.webhookBaseUrl` is set on `api`**, the role that validates the switch to webhook mode and
  shows each connection's webhook URL. It is the public https origin that reaches the gateway
  replicas, e.g. `https://im.example.com`. Plain http is accepted only for loopback addresses with
  `tools.oauthAllowInsecureLoopback` (testing). The setting isn't hot: a change needs a restart of
  `api`. The connection page then shows the webhook URL to register with the platform. Until the base
  URL is set, switching a connection to webhook mode is refused (`channel.webhook_unavailable`). In
  compose, uncomment `CAPYBARA_CHANNELS__WEBHOOK_BASE_URL` in the `api` service, or set it in a
  `compose.override.yaml` together with the gateway port:

  ```yaml
  # docker/compose.override.yaml
  services:
    api:
      environment:
        CAPYBARA_CHANNELS__WEBHOOK_BASE_URL: https://im.example.com
    gateway:
      environment:
        # The HTTPS proxy as the gateway sees it (here: a proxy on the host; see below)
        CAPYBARA_HTTP__TRUST_PROXY: 172.23.0.1
      ports:
        - "127.0.0.1:8081:8080"
  ```
- **The gateway's trust proxy must be `false` or the proxy's address / CIDR, never `1`.** The webhook
  port is reachable without going through `web`, so a hop count would let any caller forge
  `X-Forwarded-For`. In compose, set `CAPYBARA_GATEWAY_TRUST_PROXY` to the proxy's address as the
  gateway sees it (a comma-separated list of addresses / CIDRs works too), or leave it `false` (the
  default). A proxy on the host connects from the bridge gateway of the `default` network (the
  gateway's other network, `devices`, carries only `web`'s `/device/connect` forwarding):
  `docker network inspect capybara_default --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'`.
- **Limits:**
  - Bodies over `channels.webhookMaxBodyBytes` (default 1 MiB) get 413.
  - Unknown connections, disabled connections and connections that aren't in webhook mode all get
    the same 404.
  - The kernel acks only after every event has been queued. If queueing fails or takes longer than
    10 s, it answers 503, so the platform retries. Duplicate deliveries are dropped.
  - A gateway replica that doesn't have the channel extension loaded right now (during a rolling
    upgrade, or while the extension is being disabled or upgraded there) answers 503
    `extension.unavailable`, and the platform retries, usually reaching another replica.

Platform setup:

- **Slack:**
  - Set the connection's `signingSecret` (app settings → Basic Information → Signing Secret).
    Requests are verified with it and must be no older than 5 minutes. Without it, every webhook
    request is refused.
  - Turn Socket Mode off in the Slack app.
  - Use the webhook URL as both the Event Subscriptions Request URL and the Interactivity Request URL.
  - `appToken` is optional in webhook mode, because only Socket Mode uses it.
- **Lark:**
  - Under Events & Callbacks, set the subscription method to send events to your server, and use the
    webhook URL. Configure **card callbacks there too**, under Events & Callbacks, with the same URL.
  - Set an **Encrypt Key** (recommended) and copy it to the connection's `encryptKey`. Requests must
    then be encrypted and signed, which also protects against replays.
  - Copy the Verification Token to `verificationToken`.
  - Without `encryptKey`, only plaintext requests with a matching `verificationToken` are accepted.
    That mode is weaker: the token is static and there is no replay protection.
  - With neither secret set, every request is refused.

**Known limitation: duplicate Slack cards.** Slack has no idempotency key for sending messages. If a
worker crashes after Slack accepted an approval or question card but before the kernel recorded it,
the retry can post the card a second time. This is rare, and both copies act on the same request.
Lark and the test fake deliver exactly once.

## File sharing and rendered HTML

Members can share one conversation file through a link `https://<CAPYBARA_PUBLIC_URL host>/s/<code>`,
and HTML files render in full (scripts, CDN libraries) in the conversation's right panel and on the
share page. See [the conversation guide](../guide/conversation-ui.md#sharing-a-file) for what people
see.

- **External links are off until two people turn them on.** The super admin allows them in the
  admin console (部署设置 / "Deployment settings" › 对外分享 / "External sharing"), then an org admin
  turns them on in the org's settings. Internal links (signed-in members of the org) need neither.
  Turning the platform switch off stops every external link of every org at once; links that have
  not expired work again when it is turned back on.
- **Config:** `sharing.external` (`CAPYBARA_SHARING__EXTERNAL`, `allow` | `deny`, default `deny`) and
  `sharing.maxExpiryDays` (`CAPYBARA_SHARING__MAX_EXPIRY_DAYS`, 1 to 365, default 30: the longest
  expiry a link may get; external links always expire). Set in the environment, file or Nacos, a
  field is read-only in the console; otherwise the super admin edits it there (stored in
  PostgreSQL). See [docs/config.md](../config.md).
- **CDN allowlist** (`htmlRenderCdnAllowlist`, admin console only): the `https://` origins (scheme,
  host, optional port; no paths or wildcards) rendered HTML may load scripts, styles, fonts and
  images from. Default `https://cdnjs.cloudflare.com`, `https://cdn.jsdelivr.net`,
  `https://unpkg.com`, `https://fonts.googleapis.com`, `https://fonts.gstatic.com`. A change applies
  to the next document load. Remove an origin you don't want browsers to contact; an air-gapped
  deployment can host a mirror and list only that.
- **Widening is a person's act.** An API token or the Platform tool can only turn the switches off,
  lower the expiry maximum and remove CDN origins; allowing external sharing, raising the maximum
  and adding an origin need a person in the web console.
- **No presigned URL serves shared or rendered content.** The kernel streams the snapshot and the
  HTML document itself, with a sandbox content security policy; nothing extra to configure in
  object storage. Snapshots live under `kernel/<orgId>/shares/` in the bucket: a revoked link's
  snapshot is deleted right away (through the outbox), an expired one's by the daily share sweep on
  the `worker` role once it has been expired for 7 days.
- **The `share-open` rate limit keys on the client address.** Failed lookups of `/api/v1/s/<code>`
  count (30 per address per 10 minutes) so codes cannot be enumerated. The address is the one the
  kernel derives through `http.trustProxy` (and, in front of `web`, `CAPYBARA_WEB_TRUST_PROXY`):
  behind a proxy that isn't trusted, every visitor has the proxy's address and they all share one
  limit, so a few bad links can lock everyone out of share links for 10 minutes. Configure the
  trusted proxies as in [HTTPS, the public URL and cookies](#https-the-public-url-and-cookies).

Residual risks the design accepts (spec `docs/superpowers/specs/2026-11-18-file-sharing-design.md`,
"Isolation without a second origin"):

- Shared and rendered HTML is served under the app's own domain, in an opaque sandboxed origin: it
  cannot read the app's cookies or storage, call `/api` with the session, script the page around it
  or navigate the app's window, but a hostile page can still look like a sign-in page on your domain
  (phishing look-alike).
- A script may encode data into the URL of a resource it loads from an allowlisted CDN; the CDN
  operator sees it. Keep the allowlist short.
- The document is served with `referrer-policy: no-referrer`, but an HTML file can override that for
  its own requests with `<meta name="referrer">`, so an allowlisted CDN may see the document URL. That
  URL holds a short-lived document token (5 minutes, good only for loading that one document), not a
  session or the share code.
- A share-scoped embed token (an extension previewer on a share page) lives up to 5 minutes and
  names no viewer: after an org admin disables that previewer, or after a viewer of an internal
  link leaves the org, a token already issued keeps working for up to that long. Revoking the link
  stops it at once (the share is checked on every use).
- Guests of an org count as its members for internal links: a guest who has the link can open it.

## Connected devices

People can connect their own laptop or server as a local device with `@capybara-hq/device`
(`capybara-device`, see [its README](../../packages/device/README.md)). Local devices are the
`device-local` plugin's (a bootstrap preinstall, on in every organization; an org admin may switch it
off), served over the kernel's dial-in channel (config `devices.dialIn`,
`CAPYBARA_DEVICES__DIAL_IN__*`). The program opens one long-lived WebSocket to the kernel's
`gateway` role. Check `protocols.device` in `GET /api/v1/meta` for the loaded provider.

**Protocol 10 only.** Schedule the [cutover](release.md#device-provider-and-protocol-cutover)
with a connection outage. Drain protocol 9 work and host services first. Preserve the device
journal and registration through verification. Protocol 10 rejects protocol 9 credentials.
Install the matching device program and sign in again to the same logical device. Confirm
the scope again before entering auto mode. Keep admissions closed if any stop is unproven.

**Host service updates.** The super admin reviews the local-agents revision on each deployment
([#1940](https://github.com/capybara-hq/core/issues/1940)). Each new daemon files digest also
requires the owner to approve the named service again on each device. The owner can do this
remotely within the local limit selected at login. Only local action can raise that limit.
Background jobs cannot accept the update for the owner.

- **Route and origin.** The program connects to `wss://<http.publicUrl host>/device/connect`
  (`GET`, outside `/api`, `Authorization: Bearer cap_dev_...`), which must reach a **gateway**
  replica over TLS (`wss://`). The `web` server forwards exactly that WebSocket upgrade to
  `CAPYBARA_WEB_GATEWAY_URL` (an http(s) URL; compose sets `http://gateway:8080` and puts `web` and
  `gateway` on the `devices` network): it pipes the raw connection with the original request line
  and headers (`Authorization`, `X-Capybara-Device-Protocol`) and refuses upgrades on any other path.
  Unset, it forwards to `CAPYBARA_KERNEL_URL`, which is right whenever that kernel runs the gateway
  role (a single process with every role); set it only when gateway replicas run apart, as compose does.
  Alternatively, your reverse proxy or load balancer may route `/device/connect` on the public
  origin (`CAPYBARA_PUBLIC_URL`) to the gateway replicas directly; then the upgrade never reaches
  `web`. Route `/device/stream` (the browser live view, authenticated by a `?ticket=` query) the same
  way, and keep that query out of your access logs. The gateway serves only a real WebSocket upgrade;
  a plain request gets 404.
- **Per-client viewer limit.** The gateway limits `/device/stream` upgrades per client address
  (120 a minute) only when its `http.trustProxy` trusts the hop in front of it; otherwise the limit
  is off (each ticket is single-use and unguessable, so the limit is defence in depth). `web` sends
  the client address as `X-Forwarded-For` on that path, so set `CAPYBARA_GATEWAY_TRUST_PROXY`
  (compose) or the gateway's `CAPYBARA_HTTP__TRUST_PROXY` to the web tier's address or CIDR as the
  gateway sees it; with your own proxy routing `/device/stream`, to that proxy's address. Never a hop
  count when the gateway is reachable directly.
- **WebSocket upgrade.** The proxy must pass `Upgrade` and `Connection: upgrade` and not buffer the
  stream (nginx: `proxy_http_version 1.1`, `proxy_set_header Upgrade $http_upgrade`,
  `proxy_set_header Connection "upgrade"`).
- **Long idle connections.** A connection stays open for as long as the machine is online. The
  gateway pings every 20 s and the program reconnects after 60 s without any frame from it, so a
  proxy idle timeout of at least 60 s is enough. Don't set a maximum connection age shorter than a
  few hours: the program reconnects, but a command in flight waits out the reconnect grace.
- **Replicas.** Any gateway replica can hold the connection; one lease per device
  (`capk:device-lease:<deviceId>`) keeps it to one connection across replicas, and the newest
  connection wins. Requests from api and worker replicas reach the holder through Redis.
- **Config.** `devices.dialIn.reconnectGraceSeconds` (how long a disconnected machine is not yet
  reported offline, default 120; also sent to the program at sign-in), `leaseTtlMs`,
  `authCodeTtlSeconds`, `pollIntervalSeconds` and `maxFrameBytes`; names and defaults in
  [docs/config.md](../config.md). Environment variables follow the usual rule
  (`CAPYBARA_DEVICES__DIAL_IN__RECONNECT_GRACE_SECONDS`).
- **Sign-in** uses the public routes `POST /api/v1/device/authorize` and `/device/token` and the web
  page `/devices/link`, so `CAPYBARA_PUBLIC_URL` must be the origin people open in the browser.
- **Desktop client sign-in.** The desktop client (`capybara-hq/clients`, an external app) signs
  in through `/api/v1/app-auth` and the web consent page `/apps/authorize`. It needs `http.publicUrl`: without
  it the authorize route answers `app_auth.unavailable` and `GET /api/v1/meta` reports
  `features.appSignIn: false`. `auth.appRedirectUris` lists the redirect URIs an app may receive
  the code at (default `capybara://auth/callback`; a fork shipping its own build adds its URI);
  `GET /api/v1/meta` returns them as `appRedirectUris` (an empty list while app sign-in is off).
  `platform.name` and the platform icon (admin settings) are what `GET /api/v1/meta` shows the
  client before sign-in.

## Conversation sandboxes

Catalog 21 requires the reviewed Docker and E2B releases described in the
[rollout order](release.md#one-commit-pins-what-core-takes-from-capybara-hqplugins).
On an isolated host, enroll the paired Docker Engine and configure runsc with OCI seccomp.
A device-only Engine requires a reviewed `host.no-isolation` deployment. The runc example
below applies only to that deployment. E2B requires isolation and the reviewed template.
A failed isolation supervisor leaves affected work unavailable. The kernel requires an exact
official marketplace publisher proof or a Docker bootstrap pin. During a rolling upgrade,
the latest recorded bootstrap pin can differ from the running kernel's built-in version.
**An operator manifest run with `capybara bootstrap --manifest` is a Docker trust root.**
Use only a reviewed release manifest. The kernel checks the recorded archive's npm name
(`@capybara-hq/plugin-device-docker`) and integrity against the package bytes.
Third-party cloud providers require reviewed server full access and receive no broker rows.
Revisions declaring named Engine access cannot run. See the [upgrade steps](upgrade.md#remove-named-engine-access).

Compose starts `sandbox-proxy` and `device-engine-guard` by default and configures the preinstalled
`device-docker` plugin with `tcp://sandbox-proxy:2375`. The kernel transport uses the published images
`ghcr.io/capybara-hq/capybara-sandbox` and `ghcr.io/capybara-hq/capybara-sandbox-egress` on first use.

When trying the [Quickstart](../../README.md#quickstart), install `model-fake`, then switch on
**device-docker** in **Plugins** as an organization admin before creating the agent. The
`device-docker` plugin is initially off in every organization.

Compose sets device-docker's `runtime` to `runc`: the plugin defaults to gVisor (`runsc`), which a
stock Docker daemon does not have. Every device then shares the host kernel, which suits one
organization or a trusted deployment. With gVisor installed and registered as the Docker runtime
`runsc` with `--oci-seccomp`, set `CAPYBARA_DEVICE_DOCKER_RUNTIME=runsc` in `.env` and run
`docker compose up -d`. Register it in `/etc/docker/daemon.json` and restart Docker:

```json
{ "runtimes": { "runsc": { "path": "/usr/local/bin/runsc", "runtimeArgs": ["--oci-seccomp"] } } }
```

`docker info --format '{{json .Runtimes}}'` then lists `runsc` with that argument. Without it gVisor
ignores the seccomp profile the kernel sets on each device, so the device-engine guard reports
runsc as missing and isolated placement refuses. Under runsc that profile is defence in depth: the
gVisor kernel is the boundary, and the profile filters what reaches it. The setting comes
from the environment, so the admin console shows device-docker's runtime read-only; a value chosen
there before is overridden.

Every device instance stays within the platform's size maxima: 64 CPU cores and 262144 MiB of
memory unless `.env` sets `CAPYBARA_SANDBOX_MAX_CPUS` and `CAPYBARA_SANDBOX_MAX_MEMORY_MB`. Compose
gives both values to the kernel (`sandbox.limits.maxCpu`, `sandbox.limits.maxMemoryMb`), which
refuses larger sandbox limits at save time, and to the device-engine guard, which refuses a larger
Docker instance. Keep the two in step: set them only in `.env`.

Set `CAPYBARA_DEVICE_DOCKER_ENDPOINT` in `.env` to override the default endpoint (for devices on
another machine, see [Docker devices on a separate host](#docker-devices-on-a-separate-host)). To turn off
Docker sandboxes for this deployment, add these lines to `.env`, then run `docker compose up -d`:

```dotenv
CAPYBARA_DEVICE_DOCKER_ENDPOINT=
CAPYBARA_SANDBOX_PROXY_SCALE=0
CAPYBARA_DEVICE_ENGINE_GUARD_SCALE=0
```

The empty endpoint leaves `device-docker` pending configuration. The kernel logs where to configure
it at INFO. The zero scales keep the proxy and the guard stopped on subsequent Compose runs. To
restore the defaults, remove the entries and run `docker compose up -d` again.

**The route.** The kernel roles reach Docker only this way:

```
api / worker / gateway ── internal "sandbox" network ──► sandbox-proxy (HAProxy, the Engine API allowlist)
  ── Unix socket on a volume only these two mount ──► device-engine-guard ──► /var/run/docker.sock
```

- `device-engine-guard` is the only container that mounts the Docker socket. It runs as uid 10003
  in the socket's group (`CAPYBARA_DOCKER_GID`), on no network, with one replica. It answers the
  kernel's challenge and attest itself, checks the caller secret, measures the Engine (`/info`
  and the pinned images) and forwards a business request only on a connection that attested. It
  mirrors the allowlist and checks container and network create bodies itself.
- `sandbox-proxy` reaches no Engine: its only backend is the guard socket
  `/run/capybara-device-engine-guard/guard.sock` (mode 0660, group 10005, which HAProxy's uid 99
  joins). It sets `x-capybara-src` from the client address and never reuses a guard connection
  across clients.
- Whoever reaches `sandbox-proxy` can talk to the guard. So it sits only on the internal `sandbox`
  network, which only the kernel roles join, and **neither it nor the guard ever publishes a port,
  not even on 127.0.0.1**. Keep it that way in any other deployment too: never publish the socket
  proxy to a host address. `pnpm check:compose-sandbox` holds the shipped files to this.
- Every kernel role calls the extension: `worker` for tool calls, `gateway` for browser live views
  (`/device/stream`) and `api` for plugin UI routes. A role that cannot reach the proxy breaks its
  part (for example the live view never opens), so all three join the network; `web` never does.

**Docker Desktop is not supported for Docker devices.** The guard checks the Docker socket on every
open: a socket, owned by root and by the configured non-zero docker group, not writable by others.
Inside Docker Desktop's VM the socket is `root:root` (gid 0), so every attest is refused and Docker
devices stay unavailable (the rest of the deployment works). A Linux host with the usual
`root:docker` socket is fine. `capybara doctor isolation` on the host checks the socket the same
way.

**Backups and the device Engine key.** The guard's key K lives on the `device-engine-key` volume
(labelled `dev.capybara.backup=exclude`). The guard creates it once and never regenerates it.
**Exclude that volume from every backup** (with volume-level backups, skip
`<project>_device-engine-key`; with host snapshots, exclude its mount point under
`/var/lib/docker/volumes/`). The Engine pairing record lives in PostgreSQL and binds a tag derived
from K:

- After a host or PostgreSQL restore, the restored record meets a new K. Every tag differs, and
  every Docker device fails closed as `device.unavailable` until the super admin re-enrolls.
- Losing K has the same effect, and is the intended way to force it.
- To recover, run inside a kernel container, after the restore:

  ```bash
  docker compose exec api node /app/bin/capybara.mjs doctor isolation   # the guard and the record
  docker compose exec -it api node /app/bin/capybara.mjs device-engine enroll
  ```

  `enroll` shows the measured facts and the impact, and writes only the record's tag, mode and
  generation. If the daemon is the same one, every container is reachable again; if it changed,
  the devices' instances are gone and are recreated on next use.

Isolation (runc or gVisor), egress allowlists and limits are described in
[the device-docker README](https://github.com/capybara-hq/plugins/blob/main/plugins/device-docker/README.md).
Offline route (no access to ghcr.io): build the images locally with
`docker compose --profile sandbox-build build` (a git build context, so it needs git and access to
GitHub), or `docker build -t capybara-sandbox:latest https://github.com/capybara-hq/plugins.git#<commit>:plugins/device-docker/image`
and `.../egress-proxy` for `capybara-sandbox-egress:latest`. Set `CAPYBARA_SANDBOX__IMAGE` for the
kernel roles in [a Compose override](#more-kernel-settings-composeoverrideyaml) and set the
plugin's `egressProxyImage` on **Admin → Plugins → device-docker → Extension** to the respective tags.

### Docker devices on a separate host

Devices can run on another Docker host than the kernel, for example to keep agent workloads off
the machine that holds the database. The kernel then talks to that host's Docker only through a
socket proxy running there.

1. On the Docker host (Docker Engine 25 or newer, a Linux host with a `root:docker` socket), run
   the device-engine guard and the proxy as `docker/compose.yaml` defines them. Use the kernel
   deployment's own `CAPYBARA_DEPLOYMENT_ID` and caller secret, the kernel image of the same
   release (`ghcr.io/capybara-hq/capybara-api:<version>`), the HAProxy digest and the two pinned
   sandbox image digests `docker/compose.yaml` names, and `docker/sandbox-proxy/haproxy.cfg`.
   Publish the proxy **only on the host's private address**, never on a public address,
   `0.0.0.0` or `127.0.0.1`:

   ```sh
   API=ghcr.io/capybara-hq/capybara-api:<version>
   docker volume create capybara-guard-socket
   docker volume create --label dev.capybara.backup=exclude capybara-guard-key   # never back it up
   # The caller secret, typed at the prompt (not in shell history), into a file only uid 10003 reads.
   read -rs -p 'CAPYBARA_DEVICE_ENGINE_CALLER_SECRET: ' secret; echo
   printf '%s' "$secret" | sudo install -D -o 10003 -g 10003 -m 0400 /dev/stdin \
     /etc/capybara/device-engine-caller-secret
   unset secret
   # Own the volumes for the guard (uid 10003): socket group 10005, key group 10004.
   docker run --rm --user 0 --network none --entrypoint sh --cap-drop ALL \
     --cap-add CHOWN --cap-add FOWNER --cap-add DAC_OVERRIDE --cap-add FSETID \
     --security-opt no-new-privileges:true \
     -v capybara-guard-socket:/run/capybara-device-engine-guard \
     -v capybara-guard-key:/var/lib/capybara-device-engine-key "$API" -c \
     'install -d -o 10003 -g 10005 -m 2750 /run/capybara-device-engine-guard &&
      install -d -o 10003 -g 10004 -m 2750 /var/lib/capybara-device-engine-key'
   docker run -d --name device-engine-guard --restart unless-stopped --network none \
     --user 10003:10003 --group-add "$(stat -c %g /var/run/docker.sock)" \
     --read-only --cap-drop ALL --security-opt no-new-privileges:true \
     -e DEVICE_ENGINE_GUARD_SOCKET=/run/capybara-device-engine-guard/guard.sock \
     -e DEVICE_ENGINE_SOCKET_GID="$(stat -c %g /var/run/docker.sock)" \
     -e DEVICE_ENGINE_KEY=/var/lib/capybara-device-engine-key/k \
     -e DEVICE_ENGINE_SANDBOX_IMAGE=<the pinned sandbox image digest> \
     -e DEVICE_ENGINE_EGRESS_IMAGE=<the pinned egress image digest> \
     -e CAPYBARA_DEPLOYMENT_ID=<the kernel's CAPYBARA_DEPLOYMENT_ID> \
     -e DEVICE_ENGINE_CALLER_SECRET_FILE=/run/secrets/caller \
     -v /etc/capybara/device-engine-caller-secret:/run/secrets/caller:ro \
     -v /var/run/docker.sock:/var/run/docker.sock \
     -v capybara-guard-socket:/run/capybara-device-engine-guard \
     -v capybara-guard-key:/var/lib/capybara-device-engine-key \
     --entrypoint node "$API" /app/node_modules/@capybara-hq/kernel/dist/sandbox/device-engine-guard/main.js
   docker run -d --name sandbox-proxy --restart unless-stopped --user 99:99 --group-add 10005 \
     --read-only --cap-drop ALL --security-opt no-new-privileges:true \
     -p 10.0.0.5:2375:2375 \
     -v capybara-guard-socket:/run/capybara-device-engine-guard \
     -v "$PWD/haproxy.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro" \
     haproxy:3.2-alpine@sha256:<the digest compose.yaml pins>
   ```

   The proxy never mounts the Docker socket: the guard, on no network, is its only path to it.

2. Allow only the kernel's hosts to connect to that port (a cloud security group, or the
   `DOCKER-USER` iptables chain: Docker's published ports bypass `ufw`). Every kernel role needs it:
   `worker` for tool calls, `gateway` for live views and `api` for plugin UI routes. In Compose these
   containers reach it over the `default` network; nothing else on the Docker host is needed.
3. In `.env` on the kernel's side, point the plugin and the kernel's route at the proxy and stop
   the bundled proxy and guard, then run `docker compose up -d`:

   ```dotenv
   CAPYBARA_DEVICE_DOCKER_ENDPOINT=tcp://10.0.0.5:2375
   CAPYBARA_SANDBOX_PROXY_SCALE=0
   CAPYBARA_DEVICE_ENGINE_GUARD_SCALE=0
   ```

   and in a `compose.override.yaml` for `api`, `worker` and `gateway`:
   `CAPYBARA_SANDBOX__DOCKER_ENGINE__URL: http://10.0.0.5:2375`.

4. On the Docker host, pre-pull `ghcr.io/capybara-hq/capybara-sandbox` and
   `ghcr.io/capybara-hq/capybara-sandbox-egress` at the plugin's version, and install and register
   gVisor there (registered as `runsc` with `--oci-seccomp`, as above) before setting
   `CAPYBARA_DEVICE_DOCKER_RUNTIME=runsc`: the images and the runtime belong to the host that runs
   the containers.
5. List the Docker host's public addresses in the plugin's `deniedCidrs` (**Admin → Plugins →
   device-docker → Extension**). With a local endpoint the plugin denies the host's own addresses
   from inside devices by itself; with a remote one it cannot know them.

Use an address in a private range (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) or
`100.64.0.0/10`: the devices' egress proxies always refuse those, so a device cannot reach the
proxy either.

Not supported: **the proxy has no TLS** (`haproxy.cfg` binds plain HTTP on `:2375`, and the
plugin's endpoint is `tcp://` or `unix://` only). The guard's caller secret authenticates each
attest, but a process that reaches the proxy can relay a challenge, so the network position stays
the first protection: only the kernel may reach it. Across an untrusted network, put your own encrypted tunnel (WireGuard, an
SSH tunnel, stunnel) between the kernel and the Docker host and point the endpoint at the tunnel. The plugin's setup guide on the extension page and its
[README](https://github.com/capybara-hq/plugins/blob/main/plugins/device-docker/README.md#run-the-docker-host)
cover the same steps.

## Row level security (`db.rls`)

### Upgrade to migration 0226

The normal upgrade applies 0226, including on installations using their original database login.
Compose applies it through `init`. The migration requires an `org_scope` policy on each kernel
table with an `org_id` column and enables and forces those policies in one transaction.
A non-superuser schema owner can continue to serve requests with an explicit `db.rls=off`
or `scoped`, because the policies admit all rows in these modes.

**Backups and restores.** After 0226, a non-superuser owner subject to RLS must pass
`pg_dump --enable-row-security` when dumping table data. A superuser or a role with
`BYPASSRLS` and the required grants can take a full dump and restore data via `COPY FROM`.
For a restore as an owner subject to RLS, make the dump with `--inserts` and enable row
security during restore. Restore through this path only when the policies admit the complete
data set. Rehearse the restore with the deployment's backup identity and options.
[PostgreSQL pg_dump](https://www.postgresql.org/docs/17/app-pgdump.html#APP-PGDUMP-OPTIONS)
· [PostgreSQL COPY](https://www.postgresql.org/docs/17/sql-copy.html#SQL-COPY-NOTES)

**Apply this upgrade with writers stopped.** After pulling the new images, stop every API,
worker and gateway replica and let their database transactions finish. Leave PostgreSQL and
Valkey running. For Compose, run:

```sh
docker compose stop api worker gateway
docker compose up --no-deps --force-recreate --exit-code-from init init
docker compose up -d api worker gateway
```

Start the serving replicas after `init` exits successfully. Locks are held through commit,
and an open transaction can block the whole upgrade. On a disposable PostgreSQL 17.12 copy
with 20 orgs, 10,000 conversations, and 1 million events (355 MB including indexes), 0226 held
82 granted table-level `ACCESS EXCLUSIVE` locks before commit. Over seven runs per condition,
the observed transaction wall time through commit was 4.7 ms median (4.3–17.6 ms) with writers
stopped and 39.8 ms median (39.3–198.0 ms) with four concurrent short read/write transactions.
An open reader caused the migration to abort at 2.00 seconds with lock timeout. The
[measurement notes](../superpowers/specs/2026-11-23-postgres-rls-design.md#phase-5-migration-locks)
describe the fixture and timing.

### Enable enforcement after the upgrade

The kernel and Compose both default to `db.rls=enforce`. The Compose file
sets `CAPYBARA_DB__RLS=enforce` with split roles for every kernel role, so a Compose deployment
needs none of the steps below. Other deployments enable it like this:

1. Run `docker/db-roles.sql` as the bootstrap administrator (Compose: the `db-roles` service).
   The default kernel schema owner is `capybara_owner`. For a custom split-role
   setup, set `CAPYBARA_DB__RLS_OWNER_ROLE` to the actual owner of the kernel schema and its
   org tables.
2. Set the serving `CAPYBARA_DB__URL` to the restricted runtime login.
   Keep the owner URL in the one-shot migration environment.
3. Set `CAPYBARA_DB__RLS=enforce` and roll the replicas. Startup in enforce mode refuses
   privileged or owner logins, unexpected kernel ownership, and missing, inactive, or
   mismatched org policies.
4. Check readiness and verify canaries in two orgs. Open a workspace and a conversation in
   each org, complete an agent turn, and verify that a request in one org cannot read a
   conversation from the other.

For rollback during the observation period, set `CAPYBARA_DB__RLS=scoped` or
`CAPYBARA_DB__RLS=off` and roll the replicas. The installed policies admit every row in
these modes, and the backup and restore requirements above still apply.

In `scoped` and `enforce` modes, the kernel sets scope for each transaction and reuses prepared
reads on the same session. Give its pool direct connections or a session-mode proxy.
The integration and container tests apply the same owner migration to disposable databases
and use the restricted runtime login. They run split roles: each extension's login is
provisioned through the worker's reconcile path by a non-superuser provisioner of that test
database, as in production. Set `CAPYBARA_TEST_RLS=off` for the control run of those test
projects.

The Collab, Memory, Todo and Device Local plugin policies stay dark until their two-org
enforce tests pass. Keep Device Local trusted and its policies dark until a release ships the
[authenticated first-hello org binding fix](https://github.com/capybara-hq/plugins/pull/394).

## E2B template

### Build on the platform

Enable the installed `device-e2b` plugin and approve its permissions. Configure the
[marker secret](#the-e2b-marker-secret) before creating devices. A super admin can then
build a **private** template from the plugin's platform tab.

1. Save the team's API key, HTTPS API origin and domain. Set the timeout and domain
   allowlist support for your deployment. Leave the template empty for the first build.
   Saving settings does not start a build.
2. Under **Sandbox template**, choose **Build template**. This consumes E2B resources.
   A worker builds the pinned recipe in the background. You can leave the page.
3. Check the resulting alias. The kernel fills `template` after verifying the private alias.
   If the requester lost super admin access, another super admin can choose
   **Use this template**. If the key or endpoint changed, review the settings and build again.

When the recipe changes, rebuild from the same section. Existing devices keep their
previous template. Keep those aliases intact. The kernel never deletes templates.
After a failed registration, check the alias in E2B for a possible empty template.

### Build manually for startup configuration

If startup configuration supplies any of `apiKey`, `apiUrl`, `domain` or `template`,
the platform button is unavailable. Use Python 3.10+ and inject `E2B_API_KEY` into the builder process from
your secret store. Run this from the repository root with an unused alias.

```sh
python3 docs/deploy/e2b-template/build.py capybara-sandbox-0-1-0-rc-46-h1
```

The [builder](e2b-template/build.py) requests 1 CPU, 2048 MiB and **no start command**.
It pins the Linux amd64 image for 0.1.0-rc.46 to
`ghcr.io/capybara-hq/capybara-sandbox@sha256:49cfbc83d2f01691a59a2a13706081a652649e8ea6682f59e7b5497ecd59d305`.
E2B adds two privileged helpers during base provisioning. The single [root build step](../../packages/kernel/src/sandbox/e2b-template/step.py)
checks that `/usr/sbin/mount.nfs` and `/usr/bin/fusermount3` are root-owned regular files
with mode 4755, owned by `nfs-common` and `fuse3` respectively according to `dpkg -S`.
It clears only their setuid bits. The build fails on any unexpected or missing setid file.

The builder inventories the team's template IDs before registering with a fresh
`Idempotency-Key`. It requires a new private ID, only the returned build in its
history and the same ID at the alias before starting the build and after it finishes.
Reserve the alias for one operator during the build. If registration stops, inspect
the reported ID or alias in E2B for a possible empty template. The builder never
deletes a template. Use a fresh alias for another attempt.

### Verify a manually built alias

Confirm the private alias points to the builder's reported ID. Before running any
workload, use a disposable secure VM from that ID in the same team. With the E2B
Python SDK and `E2B_API_KEY` scoped to the verification process, run the following
from the repository root. Replace `<template-id>` with the reported ID. This uploads
the reviewed file through authenticated envd as root after confirming closed egress,
then runs its read-only inventory without `--build` on both boots.

```python
import os
import uuid
from pathlib import Path

import httpx
from e2b import Sandbox

template = "<template-id>"
marker = {"capybara-sandbox-name": "w2312-" + str(uuid.uuid4())}
source = Path("packages/kernel/src/sandbox/e2b-template/step.py").read_bytes()
vm = Sandbox.create(template=template, secure=True, allow_internet_access=False,
                    metadata=marker, timeout=300)
try:
    url = "https://api.e2b.app/sandboxes/" + vm.sandbox_id
    headers = {"X-API-Key": os.environ["E2B_API_KEY"]}
    for cold in (False, True):
        if cold:
            if not vm.pause(keep_memory=False):
                raise RuntimeError("Pause failed")
            vm = Sandbox.connect(vm.sandbox_id, timeout=300)
        close = httpx.put(url + "/network", headers=headers,
                          json={"allow_internet_access": False})
        if close.status_code != 204:
            raise RuntimeError("Network close failed")
        info = httpx.get(url, headers=headers).raise_for_status().json()
        network = info["network"]
        if (info["sandboxID"] != vm.sandbox_id or info["templateID"] != template
                or info["metadata"] != marker or info["state"] != "running"
                or info["allowInternetAccess"] is not False
                or not isinstance(network, dict)
                or network.keys() - {"allowPublicTraffic", "exposeLocalhostPorts",
                                     "maskRequestHost", "httpsPorts"}):
            raise RuntimeError("Unexpected sandbox or network")
        vm.files.write("/root/e2b-review.py", source, user="root")
        vm.commands.run("python3 -I /root/e2b-review.py", user="root", timeout=120)
finally:
    vm.kill()
    if httpx.get(url, headers=headers).status_code != 404:
        raise RuntimeError("Check sandbox cleanup in E2B")
```

Require exit zero both times. The inventory checks regular files on mounts where
setid bits apply, including the workspace and nested mounts, excluding `/proc`,
`/sys` and `/dev`. It requires exactly the 14 setid paths in `ALLOWED` and rejects
file capabilities. Runtime hardening remains authoritative.

Finally, inject the same team's key as `CAPYBARA_TEST_E2B_API_KEY` only for this
command. Replace the example alias with your alias. Leave `CAPYBARA_TEST_E2B_SWEEP`
unset.

```sh
CAPYBARA_TEST_WORKERS=2 CAPYBARA_TEST_E2B_TEMPLATE=capybara-sandbox-0-1-0-rc-46-h1 pnpm exec vitest run packages/kernel/test/sandbox/e2b.live.test.ts
```

Confirm the hosted suite ran without skips and verified cleanup. Require successful
settle, harden and version on both boots with agent tree digest
`589f5fdb82ab0db3dd84fbdf914a96c32f6da3ba77c55e84bea7581edbb6fd67`.
Only then set the plugin's `template` to the verified alias and configure the
[marker secret](#the-e2b-marker-secret). Keep old aliases intact for existing allocations.

## The E2B marker secret

`devices.e2b.markerSecret` (`CAPYBARA_DEVICES__E2B__MARKER_SECRET`, 32 random bytes in base64,
for example `openssl rand -base64 32`) keys the markers of every E2B sandbox this deployment
creates: `capybara-sandbox-name` per allocation and `capybara-deployment` per deployment, both
HMAC-SHA256 values. It lives in kernel config only. PostgreSQL holds its check value,
`HMAC(secret, "check")`, written once by the first E2B create, when no E2B route, allocation or
intent exists yet (audited as `device.e2b_marker_initialized`). Every replica needs the same value.

- **Without the secret, or with a different one, every E2B call refuses.** That includes erasure:
  proving a sandbox absent needs its marker listing, so user data stays in E2B until you restore
  the secret. Back it up with the rest of the kernel config, never with the database.
- **Never rotate it.** A new secret detaches every E2B device of the deployment, and the check
  value never changes. Deleting the check row while E2B state exists refuses too; it never
  re-initializes.
- **One live database per E2B team.** A restored or cloned database running with another secret
  refuses E2B and matches none of production's sandboxes, so it can adopt, match or delete none
  of them. A clone that also copies the secret is a second live deployment on the same E2B
  team: never run one. A staging copy gets its own secret or its own E2B team
  ([restoring a database](upgrade.md#restoring-or-cloning-a-database)).

**Creating an E2B sandbox.** Each create first writes its intent, then sends one `POST`. A
member's device may have one create pending, and an org at most four; a create past either cap
refuses before anything is sent. The send has 60 s of database time. A definite reply binds the
sandbox, and a definite refusal from E2B retires the allocation. Any other outcome (a timeout, a
5xx or a lost reply) leaves the create pending. Two minutes after the send budget ends, a
worker job looks the allocation up by its marker with the allocation's own key version:

- exactly this request's sandbox: it is adopted;
- none: the create took no effect;
- several, or one this request did not make: all go to cloud erasure recovery, nothing is
  adopted, and a `create_multiple` orphan record is written.

A failed lookup backs off from 1 minute up to 6 hours. After 20 failures or 7 days, the create
ends unresolved with a `create_unresolved` orphan record. A sandbox E2B commits after its create
was settled is a `late_create` orphan for the inventory sweep below. Monitor:

- `capybara.device.e2b_create_settled{outcome,by}`: `by="reconcile"` with `outcome="bound"`
  counts lost replies. Alert on any `multiple` or `unresolved`.
- `capybara.device.e2b_create_reconcile_failures`: a steady rate means E2B listing is failing for
  the allocation's key; see `e2b_inventory_unavailable`.
- `capybara.device.e2b_create_refused{reason="cap"}`: creates refused by the pending caps.

**Frozen E2B create cleanup.** If reset reports that an unresolved create may still hold
files, restore access to the original E2B endpoint, pinned key version and marker secret.
The ten-minute inventory job schedules a separate check of the original team's running and
paused sandboxes. A complete listing by allocation name and one verified match allow the
worker to remove that sandbox. With no match the worker also requires an E2B-format 404
for any recorded transferred ID. Retry reset after the worker confirms cleanup.

If the key has been retired or lost, use the original team's E2B console to check the orphan
record against the exact ID, allocation name and deployment marker. Remove only a verified
orphan. Escalate ambiguous matches or a permanently unavailable pin to the deployment owner.
Manual deletion alone cannot release the database hold. A replacement key cannot supply
this proof. Never edit the intent or include credentials in incident reports.

**Inventory sweep.** Every 10 minutes the worker lists each E2B route's sandboxes by this
deployment's marker, running and paused, 100 per page and at most 50 pages. It deletes only on
positive evidence: a listed sandbox whose marker maps to a dead allocation of the same route
(retired, or a create that never took effect), seen again at least 10 minutes later in database
time. Alive allocations are never touched. The deletion goes through cloud erasure recovery on the
allocation's own key version; when that version was released or retired, or recovery ended while
the sandbox is still listed, the route's newest key sends one `DELETE` for that sandbox (audited as
`device.cloud_orphan_deleted_with_head`). A `DELETE` with an unclear outcome is retried only after
a later listing, backing off from 10 minutes up to about 21 hours. At most 20 deletions per org per
run, of which at most 5 are such retries. Monitor:

- `capybara.device.e2b_orphans{reason}`: any non-zero value alerts. `late_create` means a create
  landed after its intent was given up; `unknown` means a listed sandbox carries this deployment's
  marker but no allocation here, which is never deleted (another kernel uses the marker).
- `capybara.device.e2b_orphans_outcome_unknown`: a head-key `DELETE` timed out or got an unclear
  reply. A steady rate means E2B refuses the route's newest key: replace it.
- `capybara.device.e2b_inventory_truncated`: a run saw more than 5,000 sandboxes on one route.
  Cleanup is only delayed.
- `capybara.device.e2b_inventory_unavailable{reason,placement}`: the sweep could not list (`reason`
  `markers`: the secret is missing or fails its check; `closed`: no reachable E2B route; `no_head`: a
  route has no unretired key, so its sandboxes wait for a new one; `endpoint`: `device-e2b`'s
  configured `apiUrl` or `domain` is no longer the route's, see below). Alert only on
  `placement="configured"`, where isolated E2B placement is configured.

**The E2B endpoint.** The kernel makes every E2B request itself, to the `apiUrl` and `domain` in
`device-e2b`'s platform config, and only while they still match the endpoint each route
recorded. Changing either one starts new routes for new devices. Existing devices keep their old
route, which stays unreachable until you restore the old values. A self-hosted E2B on a private
address needs a `net.privateEndpoints` alias named `e2b`, with its origin set to `apiUrl` and
`device-e2b` in its `plugins`. The approved `device-e2b` revision must also hold that alias.
Without the alias, or once its decision is revoked or the plugin is uninstalled, private E2B work
and cleanup stay owed and retry; they are never dropped. A public `apiUrl` needs no alias, so
cleanup continues after uninstall. When `net.httpsProxy` is set and a public `apiUrl` is not in
`net.noProxy`, the kernel checks E2B's hosts locally before CONNECT unless DNS is delegated. The
`e2b` alias always bypasses the proxy. Replicas that run no `device-e2b` instance, such as a worker
without isolation, decide the alias from the installed revision's grant, so the sweep still
reaches a private E2B there.

## Rotating the master key

`masterKey` (`CAPYBARA_MASTER_KEY`) wraps one data key per org, which in turn encrypts that org's
stored secrets (extension, connector and channel credentials, overridden config secrets); it also
seals the one-time initial passwords waiting to be shown, and the kernel derives its signing keys
(web access tokens, embed tokens) from it. `masterKeyPrevious` (`CAPYBARA_MASTER_KEY_PREVIOUS`, a
JSON array of base64 keys) holds keys that are still read and verified but never used for new
writes. Rotating replaces the key without re-encrypting any secret: only the data keys (and pending
initial passwords) are rewrapped.

Set both keys where the rest of the kernel config lives: in Nacos or the config file, or, with
Docker Compose, `CAPYBARA_MASTER_KEY` in `.env` and `CAPYBARA_MASTER_KEY_PREVIOUS` in a
[`compose.override.yaml`](#more-kernel-settings-composeoverrideyaml) for `init`, `api`, `worker`
and `gateway` (an environment variable wins over Nacos and the file, so set each key in one place
only):

```yaml
# docker/compose.override.yaml (single quotes keep the JSON intact)
x-extra-env: &extra-env
  CAPYBARA_MASTER_KEY_PREVIOUS: '["<key>"]'
services:
  init: { environment: *extra-env }
  api: { environment: *extra-env }
  worker: { environment: *extra-env }
  gateway: { environment: *extra-env }
```

For Compose, recreate each replica after every change to either key. A restart reuses the
old file. Run `docker compose up -d --no-deps --force-recreate init` first and check that it exits
successfully. Then run `docker compose up -d --no-deps --force-recreate <service>` for
`api`, `worker` and `gateway` one service at a time,
preserving any worker scale options. The temporary previous-key environment variable above
is visible to Docker inspection. Without downtime, in this order:

1. **Back up** the current key and the database. Generate the new key: `openssl rand -base64 32`.
2. **Teach every replica the new key.** Keep `masterKey` unchanged and set
   `masterKeyPrevious` = `["<new key>"]`; restart every replica.
3. **Switch.** Set `masterKey` = the new key and `masterKeyPrevious` = `["<old key>"]`; restart
   every replica. During this rolling restart both configs can read and verify what the other
   writes and signs, because each one holds both keys.
4. **Rewrap**, once no replica runs an older config (a replica whose current key is still the old
   one keeps wrapping new data keys with it). From any one place with the new config:

   ```bash
   docker compose exec api node /app/bin/capybara.mjs secrets rewrap
   ```

   It first checks that the config holds every master key the database uses (otherwise it fails
   before writing anything and names the org or account ids and key ids; add the missing key to
   `masterKeyPrevious` and run it again). Then it rewraps every org data key, every push token,
   every sealed extension database password and every unexpired initial password, invitation link and sealed approval input (values a
   person typed on an approval card) still sealed with an old key, 500 rows per transaction, and
   prints the counts (`rewrapped N org data key(s), M initial password(s), L invitation link(s),
   S sealed approval input(s), P push token(s) and E extension database password(s) to master key
   <id>`; the id is a hash prefix, never the key). It needs only PostgreSQL. It is idempotent: a re-run, or a run after a failure
   part way through, rewraps only what is left; a run that prints only `0` counts confirms the
   rewrap is complete. Expired initial passwords, invitation links and sealed inputs are not
   rewrapped: nobody can read them any more and the hourly cleanup deletes them.
5. **Remove the old key.** Wait at least `auth.accessTokenTtlSeconds` after step 3 finished (15
   minutes by default; web sessions signed with the old key renew themselves), then clear
   `masterKeyPrevious` and restart every replica. Keep the old key with the backups taken before
   the rotation until they expire: restoring one needs it.

Skipping step 2 (going straight to step 3) works too, but only with downtime or with errors during
the rolling restart: until every replica has restarted, a replica still on the old config cannot
read data keys the new ones create or verify the web sessions they sign, so those requests fail.

## Reconciling unattributable device replacement decisions

A terminal device replacement decision (cancelled or committed) whose personal device is gone
cannot be attributed to an account. While one exists, `account-reference-device_relogin` blocks
every account erasure of the deployment, and only its org's purge deletes it. Reconcile them
without purging the org (needs only PostgreSQL; run it from any replica's image):

```bash
docker compose exec api node /app/bin/capybara.mjs relogin residual          # dry run: list
docker compose exec api node /app/bin/capybara.mjs relogin residual \
  --apply --reason "orphan rows blocking account erasure (#1556)"
```

The dry run prints `org`, `device` and `outcome` per row and changes nothing. `--apply` needs a
`--reason` and erases in pages of 128: each page locks the surviving devices by ascending id, then
the decisions by ascending hash, rechecks that a row is still terminal with no personal device
(otherwise it is skipped and counted), deletes, and writes one `device.relogin_residual_erased`
audit event with the reason, the count and the org ids (never a decision key). Pending decisions
and rows whose personal device exists are never touched. A row the org purge also refuses
(`device_relogin-ownership`: another decision names the same device or machines, the device id
or a named machine survives under another org or device) is checked at discovery and again under
the lock, listed as `conflict, left for review` and never erased. A re-run erases nothing more.

## Logs

The kernel logs through [pino](https://getpino.io). Each record is one JSON object
`{ "level": "info", "time": "<ISO 8601>", "role": "api", "msg": "...", ...fields }` on stdout
(`level` is the label, `role` the process's roles joined by `,`). Registered secrets are redacted
before a record reaches any output.

- **Console format** (`log.format`, `CAPYBARA_LOG__FORMAT`): `auto` (default) prints JSON when stdout
  is not a terminal, which is the case in containers, and readable lines on a terminal; `json` and
  `pretty` force one or the other. `pretty` puts the message on one line
  (`[2026-10-30 12:00:00.000 +0800] INFO: [pid=4242] - [reqId=...] [context=RunWorker] message`,
  each bracket only when present; `context` is the class that logged) and the other fields on
  indented `key: value` lines below it, an error with its stack; the access line reads
  `GET /api/v1/me 401 2ms`. It is colored on a terminal; `FORCE_COLOR=1` forces colors (as
  `pnpm dev:kernel` does) and `NO_COLOR=1` turns them off. JSON records carry `context` as a field.
- **Request and job context**: every HTTP request gets a request id, a valid incoming `x-request-id`
  (`[A-Za-z0-9._-]`, at most 128 characters) or a random one, returned in the `x-request-id`
  response header. Records logged while handling the request carry `reqId`; records logged by a
  queue job carry `queue`, `jobId` and, for runs, `runId`. One access line per request
  (`msg: "request"`, `method`, `url` without the query string, `status`, `ms`) at `info`; event
  streams log theirs at `debug` when they close, and `/healthz` / `/readyz` none.
- **Loki** (optional): set `log.loki.url` (`CAPYBARA_LOG__LOKI__URL=http://loki:3100`, or the full
  `/loki/api/v1/push` URL) and every record is also pushed there, batched every 2 seconds, in streams
  labelled `job="capybara"`, `role` and `level` plus `log.loki.labels`
  (`CAPYBARA_LOG__LOKI__LABELS='{"env":"prod"}'`). Basic auth: `log.loki.username` /
  `log.loki.password`. Unset, nothing is sent. A slow or unreachable Loki never blocks or stops the
  kernel: failed batches are dropped, at most 10 000 records wait in memory, and stderr gets at most
  one note a minute. The settings take effect at start (restart to change them); only `log.level`
  is hot.

## Observability (OpenTelemetry)

`capybara start` initializes the OpenTelemetry SDK when tracing or metrics are enabled.
Configuration uses standard environment variables because the SDK starts before kernel configuration
is read. Set these on each replica whose telemetry you want to collect.

| Variable | Effect |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Enables tracing over OTLP HTTP/protobuf |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Enables metrics independently, with a signal-specific endpoint such as `http://otel-collector:4318/v1/metrics` |
| `OTEL_METRICS_EXPORTER=otlp` | Enables metrics using the standard shared endpoint or the SDK default when the signal endpoint is absent |
| `OTEL_METRICS_EXPORTER=console` or `OTEL_METRICS_EXPORTER=prometheus` | Preserves the explicitly selected SDK exporter. The Prometheus exporter runs its configured scrape listener |
| `OTEL_METRICS_EXPORTER=none` or `OTEL_TRACES_EXPORTER=none` | Disables the selected signal |
| `OTEL_SERVICE_NAME` | Service name, default `capybara` |
| `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_TRACES_SAMPLER`, `OTEL_METRIC_EXPORT_INTERVAL` | Standard SDK settings |
| `OTEL_SDK_DISABLED=true` | Disables the SDK |

For a metrics-only deployment, set just the metrics endpoint and enable an OTLP HTTP receiver and
metrics pipeline in the collector. Verify that the collector sees the `capybara.kernel` meter and
`service.name=capybara` on requests to `/v1/metrics`. The SDK flushes telemetry on shutdown.
Export errors stay in the SDK. Health remains available on `/healthz` and `/readyz`.

Traces cover HTTP requests, Nest handlers, outgoing HTTP and `fetch`, PostgreSQL and Redis commands
inside an active span, and BullMQ consumers. Probe requests and Loki pushes are excluded. Log records
written in an active span include `traceId` and `spanId`. Resources include `service.version` and
`capybara.roles` and a unique `service.instance.id` for each replica process.

| Kernel instrument | Unit and dimensions |
|---|---|
| `capybara.run.transitions` | Runs by outcome, including the initial start |
| `capybara.model.tokens` | Tokens by model kind, purpose and token class |
| `capybara.model.attempt.duration` | Seconds by model kind, purpose and outcome |
| `capybara.http.throttle` | Decisions by policy and outcome |
| `capybara.queue.depth` | Jobs by registered queue and state |
| `capybara.outbox.oldest_due.age` | Seconds since the oldest live row became eligible by both schedule and next attempt |
| `capybara.outbox.dead` | Dead rows |
| `capybara.extension.effects.parked` | Owed extension effects parked for a super admin redrive, by `reason`: `exhausted` (attempts used up), `invalid` (an unverifiable handoff), `grant_unconfirmed` (the revision's grant could not be confirmed for 24 h after staging: look at the grant epoch, `capybara.isolation.grant_epoch_lag_seconds`) |
| `capybara.operations.sample.fresh` | Validity by source (`queue` or `outbox`), 1 for fresh and 0 otherwise |
| `capybara.isolation.queue_seconds` | Seconds an isolated call waited for a serving lane, by `fairness_level` (`org` today) |
| `capybara.isolation.call_overhead_seconds` | Kernel-side seconds of an isolated call before its frame reaches the lane (config, grant check, admission, lane start), by `temperature` (`warm`, or `cold` after a grant read or a lane start) |
| `capybara.isolation.startup_warmups` | Warm-up outcomes by revision and reason (`ready`, `read_failed`, `timeout`, `shortfall`) |
| `capybara.isolation.lanes` | Isolated lanes by `state` (`starting`, `warm`, `busy`, `draining`) |
| `capybara.isolation.lane_utilization` | Calls in flight over the call capacity of the running lanes, per lane group |
| `capybara.isolation.lane_starts`, `capybara.isolation.lane_start_seconds` | Lane starts and their seconds to `initialize`, by `reason` (`demand`, `crash`, `registration`, `setup_check`) |
| `capybara.isolation.lane_exits` | Initialized lanes that ended, by `reason` (`normal`, `idle_reap`, `crash`, `killed`) |
| `capybara.isolation.lane_start_failures` | Lane starts that failed before `initialize`, by `reason` (`engine_capacity`: the guard refused the launch, not a crash; `cancelled`, `timeout`, `refused`, `exited`, `error`) |
| `capybara.isolation.launch_retries` | Serving lane launches started again after the guard refused them at its launch limit, by `outcome` (`retried` per attempt; `started` or `gave_up` once per lane that retried) and, for `gave_up`, `reason` (`timeout`, `no_waiters`, `stopped`, `no_lease`, `limit`). A lane retries once at a time, after 250 ms doubling to at most 2 s (±50%), and never during a hold of every start after a node limit refusal |
| `capybara.isolation.network_policy_reads` | Org network policy lookups of isolated `ctx.net` calls, by `result`: `hit` (cached at the replica's fresh grant epoch) or `miss` (read from PostgreSQL). An allowance change advances the grant epoch, so every replica reads the new policy within the 5 s revocation bound |
| `capybara.isolation.cold_wait` | Isolated calls that waited on a lane start |
| `capybara.isolation.rejections` | Isolated calls refused as `overloaded` before a lane, by `reason` (`queue_full`, `deadline`, `call_limit`, `preflight_limit`, `crash_backoff`; a lane's refused broker callbacks: `callback_budget`, `callback_limit`; work refused or cancelled because its grant could not be confirmed, not revoked: `grant_recheck_failed` (the recheck query failed) and `grant_recheck_deadline` (still unchecked at the settle deadline after an epoch change), each also logged as `isolated extension grant fenced without a revocation`; `grant_epoch_expired` (running calls fenced when the epoch expired) and `grant_epoch_unconfirmed` (admissions refused while the epoch is unreadable); a gateway connection so fenced reopens after a fresh grant check, and `grant_gateway_closed` counts one that gave up after five inconclusive checks. These reasons have their own alert, `IsolationGrantFences`) |
| `capybara.isolation.search_logs_suppressed` | Plugin log calls suppressed during isolated web search |
| `capybara.isolation.credential_response_rewrites` | Reflected credentials removed from brokered responses |
| `capybara.isolation.streams`, `capybara.isolation.stream_frames` | Open broker byte streams and their frames, by `kind` (`net`, `storage`, `models`, `upload`) |
| `capybara.isolation.grant_epoch_lag_seconds` | Seconds since the replica's last successful grant epoch read |
| `capybara.isolation.pg_cancel_unconfirmed` | PostgreSQL backends the isolated multiplexer destroyed because PostgreSQL did not confirm their cancel request in time (3 s over TCP, 1 s over a socket), by `transport` (`socket`, `tcp`), `plugin` and `revision`. A rising count over TCP points at a loaded or distant database: each one costs a new login |
| `capybara.isolation.pg_acquire_seconds` | Child-reported seconds an isolated call waited for a `ctx.db` connection, by `outcome` (`ok`: it got one; `failed`: a lease refused at the lane's limit, a connect error or a wait cancelled with its call), `plugin`, `revision`, `lane_class`, `mode`, `role` and `org`. The child sends at most 64 samples per call on the call's terminal RPC frame (answer or error), never in a callback of its own. Use `outcome="ok"` for checkout latency; a rising `failed` rate with long waits is an exhausted pool |
| `capybara.isolation.pg_acquire_samples_dropped` | Child-reported acquisition samples that never reached `pg_acquire_seconds`, labelled like it without `outcome`: those beyond a call's 64-sample reservoir, and the ones left off a terminal frame that would not fit with them, at the 256 KiB RPC frame limit or under write-buffer pressure (the call's answer or error is still sent). Untrusted: the kernel accepts at most 1,024 (16 reservoirs) per call and closes a lane that claims more, a fraction or a negative count. A steady rate means calls make many checkouts or answer near the frame limit; the histogram then undercounts |

Sum process counters across replicas. A worker samples the shared gauges under the replica lock
every 30 seconds. For each source, keep replica series whose freshness gauge is 1 and whose most
recent export is within 90 seconds, then take the maximum. A cumulative reader can repeat its
last gauge when it has no fresh measurement, so apply the freshness filter before aggregating.
An empty successful sample exports zero with freshness 1. A failed or expired sample exports
freshness 0. Metric attributes contain no account, request, run, or model identifiers. Only the
isolation metrics carry tenant identifiers: their `org` attribute names at most
`metrics.orgLabelMaxOrgs` (default 20) orgs with at least `metrics.orgLabelMinMembers` members
(default 1,000), the largest first; every other org is `other` and work for no org is `none`.
The isolation metrics also carry `plugin`, `revision` (12 hex digits of the archive digest),
`lane_class`, `mode` and `role`. The instrument names carry their unit, so the SDK's Prometheus
exporter (which adds `_total` to counters but no unit suffix) scrapes them under the isolation
capacity spec's names: `capybara_isolation_queue_seconds`, `capybara_isolation_lane_starts_total`,
and so on.

**Org ids in metric labels.** With per-org labels on, the isolation metrics carry the ids of the
deployment's largest orgs. Treat the metrics endpoint as tenant data. The SDK's Prometheus listener
(`OTEL_METRICS_EXPORTER=prometheus`) serves `/metrics` with no authentication: bind or firewall it
to a private network that only your scraper reaches, never a public address. Set
`metrics.orgLabelMaxOrgs` to 0 to label no org. Isolated
usage counts per org, plugin and hour (invocations, busy lane time, stream frames, broker callbacks
by family, `ctx.net` bytes out and in) go to `capybara.extension_usage`, flushed by each replica every 10 s.

The default HTTP quota is 600 Nest API requests per minute per authenticated principal and 600 per
client IP for anonymous public API requests. The deployment can change the limits through
`CAPYBARA_HTTP__PRINCIPAL_REQUESTS_PER_MINUTE` and
`CAPYBARA_HTTP__ANONYMOUS_REQUESTS_PER_MINUTE` with a restart. Configure `http.trustProxy` to match
the actual trusted proxy addresses. A limited client receives `429 rate_limited` with `Retry-After`.
The default quota allows requests when the Redis connection is unavailable or the check takes
more than 250 ms. The kernel counts every unavailable decision and logs at most one warning
per policy per minute on each replica. Credential checks retain their stricter limits.

## Kubernetes

There is no Helm chart yet. The compose file is the reference. A Kubernetes deployment maps to it like
this:

- **One Deployment per role:** `capybara-api`, `capybara-worker`, `capybara-gateway` and `capybara-web`.
  - Scale `api` and `web` with an HPA on CPU.
  - Scale `worker` on queue backlog (for example KEDA on Redis), or on CPU as a first approximation.
  - Give `gateway` a fixed replica count, two or more. Its replicas are for availability and fair
    share, not throughput.
- **An init Job** runs `capybara migrate`, then `capybara bootstrap` (it needs PostgreSQL and Redis:
  the bootstrap step holds the Redis lock `lock:bootstrap`, shared with starting replicas, so the
  Job and a replica never run it at the same time), and optionally
  `capybara admin create --if-none --login <login> --display-name <name> --password-file <path>`, from
  the `capybara-api` image before each rollout (e.g. a Helm pre-upgrade hook or an Argo CD sync wave).
  Kernel replicas also apply pending kernel migrations at startup, under the same advisory lock, but
  only `capybara migrate` checks the PostgreSQL version. A replica starts listening on HTTP only after
  its startup migrations finish, so run migrations in the Job rather than leaving them to the pods.
  Likewise a replica runs the bootstrap step itself when the Job didn't, and doesn't listen while a
  required bootstrap plugin failed to install. See [upgrade.md](upgrade.md).
- **Never expose `api` or `worker`.** Expose only `web`, and the gateway's webhook route if you use
  webhooks.
  - Restrict ingress to `api` with a NetworkPolicy so that only `web` pods reach it, or set
    `CAPYBARA_HTTP__TRUST_PROXY` to the web pods' CIDR instead of `1`.
  - On the gateway, set trust proxy to the ingress controller's CIDR, or `false`, and route only
    `/channels/webhook/` to it.
- **Extension packages belong in object storage.** Configure the object-store extension before you install
  extensions through the admin console. Each pod's `extensionHost.dir` (`/var/lib/capybara/plugins`) is a
  cache rebuilt from object storage or PostgreSQL, so an `emptyDir` is enough. Don't share a volume
  between pods.
- **CPU requests:** the kubelet sets each pod's cgroup CPU weight from its CPU request (pods share
  contended CPUs in proportion to their requests; a pod without one is `BestEffort` and gets the
  minimum weight). Give the kernel pods a sized CPU request, at least their measured steady use,
  so they keep their share when the node is busy. This is the Kubernetes counterpart of the
  Compose host's `capybara-kernel.slice` ([CPU weights](../../docker/isolation-host/README.md#cpu-weights)).
- **Shutdown:** set `terminationGracePeriodSeconds` to 40 or more. The kernel's shutdown budget is 30
  seconds (readiness turns 503 at the first SIGTERM; a repeated SIGTERM exits at once, see
  [Roles and scaling](#roles-and-scaling)).
- **Probes:** `/readyz` and `/healthz` on port 8080 (`CAPYBARA_HTTP__PORT`) for every kernel role, and
  `/login` on port 3000 for `web`. Give the kernel pods a `startupProbe` on `/healthz` with a
  generous failure threshold (minutes, not seconds): a pod that finds pending migrations doesn't listen
  until they finish, and a liveness probe must not kill it halfway. A swallowed fatal event (an
  unhandled rejection) makes `/readyz` answer 503, then the process stops gracefully and exits 1, and
  the pod's restart policy starts it again; `/healthz` stays 200.
- **Isolated extensions with database access:** the kernel's PostgreSQL multiplexer reaches the
  database over TCP with TLS, so no socket forwarder runs on the nodes. Leave
  `extensionHost.isolation.postgresSocket` unset, set `sslmode=verify-full&sslrootcert=<path>` on
  `db.url`, and mount the provider's CA file from a Secret or ConfigMap at that path in the kernel
  pods. The connection budget is unchanged: each extension login's `db.extensionConnectionLimit`
  is at least `replicas × backendsPerLogin + db.extensionPoolMax + 3` (see
  [Supervised third-party extensions](#supervised-third-party-extensions)).
- **Secrets:** pass `CAPYBARA_MASTER_KEY`, the database URL and extension credentials from Kubernetes
  Secrets as environment variables
  (`CAPYBARA_EXTENSION_CONFIG__<PLUGIN_UPPER_SNAKE>__<FIELD>` for extension deployment config).
  For a mounted Secret, set the corresponding `_FILE` variable to the absolute container path
  and omit the direct variable. Extension files supply literal strings only for fields declared with `secret()`. Restart
  replicas after rotation. See the [configuration reference](../config.md).
- **Extension routes on their own origin:** an Ingress for `web`'s host only, and, if you expose
  extension routes beyond embeds, a second host routing only `/plugins/` to `capybara-api` (with
  WebSocket upgrades allowed). Then set `CAPYBARA_HTTP__TRUST_PROXY` on `api` to the ingress
  controller's pod CIDR together with the web pods', never a hop count (see the
  [deployment checklist](#deployment-checklist)).

### Isolated extensions on Kubernetes

There is no chart for the isolation profile either. The compose overlay
(`docker/compose.extension-isolation.yaml`) is the reference; every requirement of
[Supervised third-party extensions](#supervised-third-party-extensions) holds. It maps like this:

- **Nodes for isolation.** Label the nodes that run kernel pods serving isolated extensions, and
  give each one a dedicated Docker Engine (not the kubelet's container runtime), its socket owned
  by a non-zero group, on a host that passes `setup.sh precheck` (cgroup v2, the swap rule,
  seccomp).
- **CPU weights on those nodes.** `setup.sh engine` puts the lanes in `capybara-lanes.slice`
  inside `capybara.slice` (weight 1000) at the cgroup root. The kernel pods are in
  `kubepods.slice`, whose weight the kubelet derives from the node's allocatable CPU (about 157 for
  4 CPUs), not in `capybara-kernel.slice`. Under contention the lanes there outweigh the kernel
  pods; the lanes slice's `CPUQuota` (`--slice-cpu`) is what keeps CPU for the kernel pods on such
  a node, so size it below the node's CPUs minus the kernel pods' requests. This is documented, not
  solved: the node layout that settles these weights belongs to the separate Kubernetes reference
  deployment project (coordinator ruling 2026-12-19, #1519).
- **One guard per node:** a DaemonSet on those nodes running the guard and its HAProxy, the only
  pod that mounts the Engine socket (`hostPath`). Expose the HAProxy through a Service with
  `internalTrafficPolicy: Local`, so each kernel pod reaches the guard of its own node, and set
  `extensionHost.isolation.engineUrl` to that Service. A NetworkPolicy admits only the kernel pods;
  the guard trusts every caller that reaches it.
- **The node budget from allocatable memory.** The guard reads `MemTotal` from the Engine, which
  is the whole host, not what Kubernetes leaves for the sandboxes. Set
  `EXTENSION_ENGINE_SANDBOX_BUDGET` to the node's allocatable memory
  (`kubectl get node <node> -o jsonpath='{.status.allocatable.memory}'`) minus the requests of the
  pods scheduled there (the kernel pods, the guard, daemon sets), and keep that much out of the
  scheduler's reach (a taint, or reservations through `--system-reserved`). The sandboxes run in
  the dedicated Engine, outside the kubelet's accounting, so Kubernetes does not see their memory.
- **The shared state directory.** Mount the guard's state directory into the guard and its `stage`
  subdirectory into the kernel pods as `hostPath` volumes at the same absolute path on both, with
  the ownership and modes the compose section gives (guard UID and GID 10002, `stage` group
  10001, mode 0770). Kernel pods need supplemental group 10001 (`securityContext.supplementalGroups`).
  `stage` also holds each lane's PostgreSQL socket, the one the sandbox connects to, so it stays a
  shared `hostPath` whatever the upstream.
- **PostgreSQL over TCP with TLS.** The multiplexer reaches the database over TCP with full TLS
  verification, so no PostgreSQL socket or forwarder runs on the nodes: leave
  `extensionHost.isolation.postgresSocket` unset, set `sslmode=verify-full&sslrootcert=<path>` on
  `db.url` and mount the CA file into the kernel pods (see [Kubernetes](#kubernetes), "Isolated
  extensions with database access"). Set `postgresSocket` only when the kernel pod can open a real
  PostgreSQL Unix socket of the same database; the upstream must ask for SCRAM-SHA-256 either way.
- **Connection limit.** Count every kernel pod the HPAs may reach, not today's replicas, when you
  compute `db.extensionConnectionLimit` (see the [deployment checklist](#deployment-checklist)).
