import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const web = "http://localhost:3000";
test("the smoke origin and cookie jar reach fixture packing", () => {
  const cwd = fileURLToPath(new URL("../../../../", import.meta.url));
  const probe = spawnSync(
    "bash",
    [
      "-c",
      `
   JAR=$(mktemp)
   trap 'unlink "$JAR"' EXIT
   printf '# Netscape HTTP Cookie File\\n' > "$JAR"
   pnpm(){ return 42; }
   (source docker/helm/test/conformance.sh)
 `,
    ],
    {
      cwd,
      env: {
        ...process.env,
        WEB: web,
        ROOT: cwd,
        NS: "capybara",
        KUBECONFIG: "unused",
        ORG: "org",
        BASE: "/api/v1/orgs/org",
        AGENT: "agent",
      },
    },
  );
  assert.equal(probe.status, 42);
});

test("signed POST targets the bucket and GET targets a key on the login origin", async () => {
  const { signedTarget } = await import("./checks.mjs");
  const root = `${web}/capybara`;
  for (const [method, path] of [
    ["POST", ""],
    ["POST", "/"],
    ["GET", "/a/b?signature=abc%2Bdef"],
  ]) {
    const target = root + path;
    assert.equal(signedTarget(web, method, target), target);
  }
  for (const [method, target] of [
    ["POST", `${root}/object`],
    ["GET", root],
    ["GET", `${root}/`],
    ["GET", `${root}-other/key`],
    ["GET", `${root}/a%2fb`],
    ["PUT", `${root}/key`],
    ["POST", "http://127.0.0.1:3000/capybara"],
  ]) {
    assert.throws(() => signedTarget(web, method, target));
  }
});

function sample() {
  const pods = ["api", "worker", "gateway", "gateway"].map((role, i) => ({
    metadata: {
      name: `capybara-${role}-abcd-${i}`,
      labels: { "app.kubernetes.io/component": role },
    },
    status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
  }));
  const rows = pods.flatMap((pod) =>
    ["h3-probe", "model-fake", "object-store-s3"].map((plugin) => ({
      replica: `${pod.metadata.name}-1-ab12cd`,
      plugin,
      isolated: true,
      available: true,
      loaded: true,
      isolationAge: 179.99,
      statusAge: 179.99,
    })),
  );
  return { pods, rows };
}
test("all four current Pods report each isolated plugin within three reconcile intervals", async () => {
  const { converged } = await import("./checks.mjs");
  const { pods, rows } = sample();
  assert(converged(pods, rows));
  for (const pod of pods) {
    assert(
      !converged(
        pods.filter((p) => p !== pod),
        rows,
      ),
    );
    assert(
      !converged(
        pods,
        rows.filter((r) => !r.replica.startsWith(pod.metadata.name)),
      ),
    );
  }
  assert(!converged(pods, rows.slice(1)));
  for (const patch of [
    { isolationAge: 180 },
    { statusAge: 181 },
    { statusAge: null },
    { available: false },
    { loaded: false },
    { isolated: false },
  ]) {
    assert(!converged(pods, [{ ...rows[0], ...patch }, ...rows.slice(1)]));
  }
  pods[3].status.conditions[0].status = "False";
  assert(!converged(pods, rows));
  pods[3].status.conditions[0].status = "True";
  pods[3].metadata.name += "-replacement";
  assert(!converged(pods, rows));
});
