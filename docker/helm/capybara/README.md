# Capybara Helm chart (reference)

Installs the four runtime roles of a Capybara deployment on Kubernetes: `api`, `worker`, `gateway`
and `web`, plus a pre-install / pre-upgrade Job that runs `capybara migrate` and `capybara bootstrap`.
PostgreSQL 16+, Valkey/Redis and object storage are **not** included: bring managed ones (the
test-only stack in [`../test`](../test/README.md) installs throwaway ones). Isolation and device
resources are opt-in.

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

  Use `secrets.extensionEnv[]` for extension fields declared with `secret()`. Set `name` to the
  variable without the suffix. The chart appends `_FILE` and mounts only the selected key.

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
  rules. With devices enabled, the kernel replicas can also reach the api Service for probe controls.
- **PostgreSQL TLS:** `postgresCA` mounts the CA at `/etc/capybara/tls/postgres/<key>` for
  `sslmode=verify-full&sslrootcert=...` in the URLs.

## Isolation

Use Kubernetes 1.30+ with ValidatingAdmissionPolicy enabled, a CNI enforcing ingress and
egress, and dedicated runsc nodes labelled `capybara.dev/runsc=true`. Set `isolation.enabled`,
a stable `deploymentId` UUID (also required without devices), and `isolation.image` to the
extension runtime manifest digest. Set its repository under `isolation.kubernetes`. The chart
sets `deployment.id` and `CAPYBARA_DEPLOYMENT__ID` for all kernel roles. Service links are off
to keep Service names beginning with `capybara-` out of the strict kernel configuration.
Leave the Kubernetes API reachable. Use PostgreSQL with verified TLS.

Use one deployment per set of cluster-wide names and separate, dedicated namespaces. By
default the chart creates them and retains them on uninstall to protect device volumes.
Drain workloads and reconcile outstanding devices before disabling isolation or uninstalling.
To manage the cluster objects separately, render with `isolation.installClusterObjects=true`
and have the platform team apply the namespaces, classes, cluster RBAC, policies and bindings
first. Install with the same settings and `isolation.installClusterObjects=false`. To supply
existing runsc classes only, set `isolation.createRuntimeClass=false`. Both probe classes must
exist for dry runs. The kernel roles need TCP access to the API and probe targets and UDP/TCP
DNS if egress is restricted. Sandbox pods can reach only the kernel link port (default TCP 7443).

For devices, set `devices.enabled`, a block-backed `devices.kubernetes.storageClass` and the
three pins from **one reviewed device-kubernetes package**. Copy the complete
`repository@sha256:…` references into `devices.sandboxImage` (device and layout) and
`devices.egressImage`, and the 64 hex digits into `devices.agentDigest`. Include all public
API CIDRs in `devices.kubernetes.apiServerPublicCidrs` and any non-private pod or Service
ranges in `devices.kubernetes.egressDeniedCidrs`. Provide pull Secrets in each target namespace.

Only the device namespace grants the kernel ServiceAccount `get` and `create` on `pods/exec`.
The WebSocket handshake uses GET. Clusters with `AuthorizePodWebsocketUpgradeCreatePermission`
also check `create` on upgrade. During K4, use the deployed kernel ServiceAccount to check both
verbs via SelfSubjectAccessReview in each namespace. Require both in the device namespace and
neither in the extension namespace. Exercise a real device probe through the kernel's
`v5.channel.k8s.io` WebSocket client and record the negotiated protocol and successful exit.
An administrator's `kubectl exec` cannot verify the kernel identity or transport.

For both backends, pin platform manifests for the target OS and architecture. Restrict the
eligible node pool accordingly using `isolation.scheduling.nodeSelector` or the supplied
RuntimeClass. The chart preserves the references verbatim and cannot infer the artifact type
from a hash. K4 must verify the actual kubelet `imageID` for fetch, extension, layout, device
and egress against each pinned manifest on that pool. An index or image config digest is
unacceptable. Stop rollout on a mismatch.

Supply four literal IP and port pairs in `devices.probeTargets` as shown in
[`ci/isolation-values.yaml`](ci/isolation-values.yaml). The offline fixture uses a documentation
address. Replace it with an operator-controlled public TCP endpoint without credentials.
Use a dedicated private TCP responder, cluster DNS on port 53 and the api Service on port 8080.
Reserve its ClusterIP before first install or use its current address on upgrade. The chart
pins the Service to `kernel.host`. Each change to the targets rolls the kernel pods with a new
immutable ConfigMap mounted read-only at `/run/capybara/device-probe-targets.json`.

## Checking the chart

`docker/helm/render-snapshots.sh` renders `ci/default-values.yaml`, `../test/values-test.yaml` and the
HPA set into `tests/snapshots/` with a pinned `alpine/helm` image; `--check` fails when a snapshot is
stale and `--lint` runs `helm lint --strict`. Only Docker is needed.

For offline admission checks, use Helm 3.16.4, Go 1.23.4+ with the modules in
`docker/helm/admission/go.mod` cached and an installed workspace. From the repository root run

```sh
pnpm exec tsc -b packages/plugin-sdk
pnpm exec tsx --tsconfig packages/kernel/tsconfig.json docker/helm/admission/generate.mjs --check
pnpm exec tsx --tsconfig packages/kernel/tsconfig.json docker/helm/admission/verify.mjs
```

Omit `--check` to regenerate the device policy after changes to the kernel builder.
The verifier runs CEL against builder JSON. Actual API defaulting, Pod Security Admission,
network controls and image identities still need cluster acceptance.

## Release chart

After the versioned images are published on main, the independent `chart` release job packages
`oci://ghcr.io/capybara-hq/charts/capybara` with the CLI version (without the Git tag's `v`).
It requires one Buildx publication record per chart image from the same workflow run and commit.
Each version tag must still match the recorded digest. The job reads the index by digest and
verifies both Linux manifests. The four role
images use index digests. Read `isolation.platformDigests` from `helm show values` on the
released chart and copy the digest of the selected architecture into `isolation.image`.
Device references still come from the reviewed device package.

For recovery, rerun the original release before its publication artifacts expire. A missing
record or a changed tag blocks packaging. The chart annotations bind the run, commit and
extension index. An existing version must match every packaged file, including these annotations.
The job skips a matching version, refuses a conflicting one and reads back each new push.
Dry runs never push charts.
