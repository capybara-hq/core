import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { platforms, publication } from "../src/helm.js";

const workflows = new URL("../../../.github/workflows/", import.meta.url);
const workflow = (file: string) => parse(readFileSync(new URL(file, workflows), "utf8"));
const manifest = (architecture: string) => ({
  platform: { architecture, os: "linux" },
  digest: `sha256:${(architecture === "amd64" ? "1" : "2").repeat(64)}`,
  mediaType: "application/vnd.oci.image.manifest.v1+json",
});
const amd = manifest("amd64"),
  arm = manifest("arm64");
it("extracts platform manifests and excludes build attestations", () => {
  expect(platforms({ manifests: [amd, arm, manifest("unknown")] })).toEqual({
    amd64: amd.digest,
    arm64: arm.digest,
  });
});
it.each([
  [amd],
  [arm],
  [amd, arm, amd],
  [amd, { ...arm, digest: "sha256:bad" }],
  [amd, { ...arm, mediaType: "application/vnd.oci.image.index.v1+json" }],
])("rejects missing, ambiguous or invalid platform pins %j", (...items) =>
  expect(() => platforms({ manifests: items })).toThrow(),
);
it("keeps chart publication independent during a normal push and same-run recovery", () => {
  const jobs = workflow("release.yml").jobs;
  const { chart } = jobs;
  expect(Object.keys(jobs).indexOf("chart") + 1).toBe(Object.keys(jobs).indexOf("images-publish"));
  for (const [name, job] of Object.entries(jobs))
    if (name !== "chart") expect((job as { needs?: string[] }).needs ?? []).not.toContain("chart");
  expect(JSON.stringify(chart)).not.toMatch(/:latest|personal-manifest|personal\.json|release-tag/);
  expect(chart.needs).toEqual(["images-plan", "images-publish"]);
  expect(chart.if.replace(/\s+/g, " ").trim()).toBe(
    "!cancelled() && github.ref == 'refs/heads/main' && needs.images-plan.result == 'success' && " +
      "((needs.images-plan.outputs.push == 'true' && needs.images-publish.result == 'success') || " +
      "(needs.images-plan.outputs.recover == 'true' && needs.images-publish.result == 'skipped'))",
  );
  const evidence = chart.steps.find((s: { uses?: string }) =>
    s.uses?.startsWith("actions/download-artifact@"),
  );
  expect(evidence.with).toEqual({
    pattern: "published-index-*",
    path: `\${{ runner.temp }}/published`,
  });
  expect(JSON.stringify(chart)).toMatch(/published-index-.*helm-cli.ts.*helm-publish.py/);
  expect(chart.permissions).toEqual({ contents: "read", packages: "write" });
  expect(JSON.stringify(chart)).toContain("needs.images-plan.outputs.version");
});
it("gates ci-ok on the planned Helm job with H2 prerequisites", () => {
  const jobs = workflow("ci.yml").jobs;
  expect(jobs.changes.outputs.helm).toContain("steps.plan.outputs.helm");
  expect(jobs.helm.if).toBe("needs.changes.outputs.helm == 'true'");
  expect(jobs["ci-ok"].needs).toContain("helm");
  expect(JSON.stringify(jobs["ci-ok"])).toContain("needs.helm.result");
  expect(JSON.stringify(jobs.helm)).toMatch(/setup-go.*plugin-sdk.*check:helm-chart --schemas/);
});
it("keeps the disposable live smoke off PRs and gated on provisioning", () => {
  const smoke = workflow("helm-smoke.yml");
  expect(Object.keys(smoke.on).sort()).toEqual(["push", "schedule", "workflow_dispatch"]);
  expect(smoke.on.push.branches).toEqual(["main"]);
  expect(smoke.jobs["helm-smoke"].if).toContain("HELM_SMOKE_ENABLED");
  expect(smoke.jobs["helm-smoke"].permissions).toEqual({ contents: "read" });
});

it("reports every missing live input before any cluster operation", () => {
  const result = spawnSync("bash", ["docker/helm/test/preflight.sh"], {
    env: { PATH: process.env.PATH },
    encoding: "utf8",
  });
  expect(result.status).toBe(1);
  for (const input of ["SANDBOX_IMAGE", "EGRESS_IMAGE", "AGENT_DIGEST", "PUBLIC_IP", "PUBLIC_PORT"])
    expect(result.stderr).toContain(`HELM_SMOKE_${input}`);
});

const release = { version: "1.2.3", revision: "a".repeat(40), run: "1234" };
const evidence = { ...release, image: "capybara-api", digest: amd.digest };
it("requires publication evidence for the exact image, run, commit, version and tag", () => {
  expect(publication(evidence, release, "capybara-api", amd.digest)).toBe(amd.digest);
  for (const record of [
    undefined,
    {},
    { ...evidence, run: "1235" },
    { ...evidence, revision: "b".repeat(40) },
    { ...evidence, image: "capybara-web" },
    { ...evidence, version: "2.0.0" },
    { ...evidence, digest: arm.digest },
  ])
    expect(() => publication(record, release, "capybara-api", amd.digest)).toThrow();
});

it("supplies the deployed conformance contract on the chart's web origin with four kernels", () => {
  const script = (name: string) => readFileSync(`docker/helm/test/${name}.sh`, "utf8");
  const smoke = script("smoke");
  const caller = smoke
    .replace("source docker/helm/test/model-turn.sh", () => script("model-turn"))
    .split("bash docker/helm/test/conformance.sh");
  expect(caller).toHaveLength(2);
  const exports = caller[0]?.match(/^export .+$/gm)?.join(" ") ?? "";
  const origin = parse(readFileSync("docker/helm/test/values-test.yaml", "utf8")).publicUrl;
  expect(origin).toBe("http://localhost:3000");
  expect(exports).toContain(`WEB=${origin}`);
  expect(caller[0]).toContain('BASE="/api/v1/orgs/$ORG"');
  expect(smoke).toContain("api:{replicas:1},worker:{replicas:1},gateway:{replicas:2}");
  const keys = ["WEB", "JAR", "NS", "KUBECONFIG", "ROOT", "ORG", "BASE", "AGENT"];
  for (const key of keys) expect(exports).toMatch(new RegExp(`\\b${key}\\b`));
  if (existsSync("docker/helm/test/conformance.sh")) {
    const callee = script("conformance");
    expect(callee).toContain(origin);
    expect(callee).toContain("/api/v1/orgs/$ORG");
    for (const key of keys) expect(callee).toContain(`\${${key}:?`);
  }
});
