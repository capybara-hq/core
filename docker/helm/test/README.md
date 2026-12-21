# Test stack for the chart (test only)

PostgreSQL 17 with TLS, Valkey and SeaweedFS (S3) as single replicas in one namespace, so the chart
in `../capybara` can be installed on a scratch cluster (k3s, kind, a trial ACK). This is **not**
part of the chart and not a production reference: no backups, no HA, passwords generated into
Secrets. Enterprises bring managed services and point the chart's Secrets at them.

Images are pinned by digest, the same ones `docker/compose.yaml` uses.

## Install

```bash
export NS=capybara
# 1. Secrets and ConfigMaps (self-signed CA and PostgreSQL certificate, random passwords, the
#    db-roles.sql ConfigMap). Chart Secrets: capybara-master-key, capybara-db (url, provisioner-url,
#    migration-url), capybara-redis, capybara-admin, capybara-s3.
docker/helm/test/create-secrets.sh

# 2. PostgreSQL, db-roles Job, Valkey, SeaweedFS and its bucket.
kubectl apply -k docker/helm/test
kubectl -n $NS wait --for=condition=complete job/db-roles job/createbuckets --timeout=10m

# 3. The chart, with this stack's values (set the digests of the images you built or released).
helm install capybara docker/helm/capybara -n $NS -f docker/helm/test/values-test.yaml \
  --set images.api.digest=sha256:... --set images.worker.digest=sha256:... \
  --set images.gateway.digest=sha256:... --set images.web.digest=sha256:...

# 4. Open it (publicUrl in values-test.yaml is http://localhost:3000).
kubectl -n $NS port-forward svc/capybara-web 3000:3000
```

`create-secrets.sh` is equivalent to these commands, one per Secret (values are examples):

```bash
kubectl -n $NS create secret generic capybara-master-key --from-literal=master-key="$(openssl rand -base64 32)"
kubectl -n $NS create secret generic capybara-db \
  --from-literal=url='postgres://capybara_runtime:<pw>@postgres:5432/capybara?sslmode=verify-full&sslrootcert=/etc/capybara/tls/postgres/ca.crt' \
  --from-literal=provisioner-url='postgres://capybara_provisioner:<pw>@postgres:5432/capybara?...' \
  --from-literal=migration-url='postgres://capybara_owner:<pw>@postgres:5432/capybara?...'
kubectl -n $NS create secret generic capybara-redis --from-literal=url='redis://valkey:6379'
kubectl -n $NS create secret generic capybara-admin --from-literal=password='<super admin password>'
```

`postgresCA` in the chart mounts the `postgres-ca` ConfigMap at `/etc/capybara/tls/postgres/ca.crt`,
which the URLs reference with `sslmode=verify-full`.

## Files

- `kustomization.yaml`, `postgres.yaml`, `db-roles-job.yaml`, `valkey.yaml`, `seaweedfs.yaml`: the
  stack.
- `values-test.yaml`: the chart's values for it (also rendered into
  `../capybara/tests/snapshots/test.yaml`).
- `create-secrets.sh`: the Secrets, with random values.
