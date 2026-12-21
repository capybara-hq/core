import { expect, it } from "vitest";
import { checkChart } from "../src/helm-chart.js";

const image = `registry.example/team/api@sha256:${"a".repeat(64)}`;
const env = {
  name: "CAPYBARA_DB__MIGRATION_URL_FILE",
  value: "/etc/capybara/secrets/db-migration-url",
};
const ref = { name: "database", items: [{ key: "owner", path: "db-migration-url" }] };
const job = {
  kind: "Job",
  metadata: { name: "demo-migrate", annotations: { "helm.sh/hook": "pre-install,pre-upgrade" } },
  spec: {
    template: {
      spec: {
        containers: [{ name: "migrate", image, env: [env] }],
        volumes: [{ projected: { sources: [{ secret: ref }] } }],
      },
    },
  },
};
const deployment = (spec: unknown) => ({
  kind: "Deployment",
  metadata: { name: "demo" },
  spec: { template: { spec } },
});
it("accepts only pinned images and the dedicated migration hook", () => {
  expect(checkChart([job, deployment({ containers: [{ image }] })])).toEqual([]);
});
it.each([
  ["Secret", { kind: "Secret" }],
  ["nested Secret", { kind: "List", items: [{ kind: "Secret" }] }],
  ["tag", deployment({ containers: [{ image: "repo:latest" }] })],
  ["missing image", deployment({ initContainers: [{}] })],
  ["truncated digest", deployment({ ephemeralContainers: [{ image: image.slice(0, -1) }] })],
  ["device pin", { kind: "ConfigMap", data: { egressImage: "example:stable" } }],
  ["env", deployment({ containers: [{ image, env: [env] }] })],
  [
    "owner key",
    deployment({
      volumes: [
        {
          projected: {
            sources: [{ secret: { ...ref, items: [{ key: "owner", path: "other" }] } }],
          },
        },
      ],
    }),
  ],
  ["unfiltered secret", deployment({ volumes: [{ secret: { secretName: "database" } }] })],
  ["kernel YAML", { kind: "ConfigMap", data: { "config.yaml": "db: {migrationUrl: example}" } }],
  ["ordinary job", { ...job, metadata: { name: "demo-migrate" } }],
  [
    "credential env",
    deployment({
      containers: [
        {
          image,
          env: [
            { name: "TOKEN", valueFrom: { secretKeyRef: { name: "credentials", key: "secret" } } },
          ],
        },
      ],
    }),
  ],
])("rejects %s", (_, bad) => expect(checkChart([job, bad])).not.toEqual([]));
