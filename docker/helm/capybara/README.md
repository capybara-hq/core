# Capybara Helm chart (reference)

Installs the four runtime roles of a Capybara deployment on Kubernetes: `api`, `worker`, `gateway`
and `web`, plus a pre-install / pre-upgrade Job that runs `capybara migrate` and `capybara bootstrap`.
PostgreSQL 16+, Valkey/Redis and object storage are **not** included: bring managed ones (the
test-only stack in [`../test`](../test/README.md) installs throwaway ones). Isolation and device
objects are added later under `templates/isolation` and `templates/devices`.

## What you must provide

- `publicUrl`: the origin browsers use, e.g. `https://capybara.example.com`.
- Image digests: every image is `repository@sha256:...`. The checked-in digests are all-zero
  placeholders that a release rewrites; set `images.<role>.digest` yourself for a checkout.
- **Existing Secrets** (the chart renders no `Secret`, ever, and stores no secret value). Each is
  mounted read-only under `/etc/capybara/secrets/` and read through the kernel's `*_FILE` variable
  ([docs/config.md](../../../docs/config.md)):

  | Value | Variable | Mounted in |
  |---|---|---|
  | `secrets.masterKey` | `CAPYBARA_MASTER_KEY_FILE` | api, worker, gateway, Job |
  | `secrets.dbUrl` | `CAPYBARA_DB__URL_FILE` | api, worker, gateway, Job |
  | `secrets.dbProvisionerUrl` | `CAPYBARA_DB__PROVISIONER_URL_FILE` | worker, Job |
  | `secrets.redisUrl` | `CAPYBARA_REDIS__URL_FILE` | api, worker, gateway, Job |
  | `secrets.dbMigrationUrl` (optional) | `CAPYBARA_DB__MIGRATION_URL_FILE` | **Job only** |
  | `secrets.setupToken`, `secrets.engineGuardCallerSecret`, `secrets.extra[]` | their `_FILE` | as listed in values |
  | `migrations.admin.passwordSecret` | `--password-file` | Job only |

  Extension credentials (`extensionConfig.*`) have no `_FILE` form in the kernel, so
  `secrets.extensionEnv[]` passes them as `secretKeyRef` environment variables, the one exception.

## Install

```bash
helm install capybara docker/helm/capybara -n capybara --create-namespace \
  -f my-values.yaml \
  --set images.api.digest=sha256:... --set images.worker.digest=sha256:... \
  --set images.gateway.digest=sha256:... --set images.web.digest=sha256:...
```

A minimal `my-values.yaml` is [`ci/default-values.yaml`](ci/default-values.yaml). Upgrades run the
migrations Job first (`helm upgrade`); a failed Job stays for `kubectl logs job/<release>-migrate`.

## Design notes

- **Config:** non-secret kernel config is a ConfigMap rendered from `config` (plus `publicUrl`,
  `cookieSecure`, `deploymentId`), mounted at `/etc/capybara/config/config.yaml` and selected with
  `CAPYBARA_CONFIG_FILE` (the default `file` source). Environment variables win. A hook copy of it
  (`<release>-config-hook`, weight -10, deleted after the Job) serves the migrations Job, because the
  release's own ConfigMap does not exist yet when a first install's pre-install hooks run.
- **Pods:** non-root (10001), read-only root file system, all capabilities dropped, seccomp
  `RuntimeDefault`. Writable: `/var/lib/capybara` (the extension cache `extensionHost.dir`, an
  emptyDir) and `/tmp`; web also `/app/.next/cache`. `terminationGracePeriodSeconds: 45`,
  `startupProbe` on `/healthz` for 10 minutes, `/readyz` and `/healthz` on 8080 (web: `/login` and
  `/healthz` on 3000).
- **Gateway:** fixed at two or more replicas (schema-enforced), no HPA. Each replica advertises
  `http://<pod IP>:8080` (`gateway.internalUrl`) for device stream hops between gateways.
- **Network:** `api` accepts only web pods (plus `networkPolicy.api.extraFrom`); the gateway accepts
  web, other gateway pods and `networkPolicy.gateway.ingressFrom`. `trustProxy` per role is set in
  values (`api` "1", `gateway` and `worker` "false", web "0"). Egress is open unless
  `networkPolicy.egress` lists rules. `networkPolicy.extraIngress` / `gatewayExtraIngress` take raw
  rules (the isolation objects use them for the link port).
- **PostgreSQL TLS:** `postgresCA` mounts the CA at `/etc/capybara/tls/postgres/<key>` for
  `sslmode=verify-full&sslrootcert=...` in the URLs.

## Checking the chart

`docker/helm/render-snapshots.sh` renders `ci/default-values.yaml`, `../test/values-test.yaml` and the
HPA set into `tests/snapshots/` with a pinned `alpine/helm` image; `--check` fails when a snapshot is
stale and `--lint` runs `helm lint --strict`. Only Docker is needed.
