import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { platforms } from "../src/helm.js";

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
it("publishes charts only after successful image publication", () => {
  const jobs = workflow("release.yml").jobs;
  const { chart } = jobs;
  expect(Object.keys(jobs).indexOf("chart") + 1).toBe(Object.keys(jobs).indexOf("images-publish"));
  expect(jobs["images-publish"].needs).toEqual(["images-plan", "images-build"]);
  expect(jobs["images-publish"].if).toBe("needs.images-plan.outputs.push == 'true'");
  expect(jobs["images-plan"].needs).toBe("publish");
  expect(jobs["images-build"].needs).toBe("images-plan");
  expect(jobs["images-build"].if).toBe("needs.images-plan.outputs.build == 'true'");
  if ("personal-manifest" in jobs) {
    const personal = jobs["personal-manifest"];
    expect(personal.needs).toEqual(["images-plan", "images-publish"]);
    expect(personal.if.replace(/\s+/g, " ").trim()).toBe(
      "!cancelled() && github.ref == 'refs/heads/main' && needs.images-plan.result == 'success' && " +
        "((needs.images-plan.outputs.push == 'true' && needs.images-publish.result == 'success') || " +
        "(needs.images-plan.outputs.all_tagged == 'true' && github.run_attempt > 1 && needs.images-publish.result == 'skipped'))",
    );
    expect(jobs["release-tag"].needs).toEqual(["images-plan", "personal-manifest"]);
    expect(jobs["release-tag"].if).toBe(
      "!cancelled() && needs.personal-manifest.result == 'success'",
    );
  }
  for (const [name, job] of Object.entries(jobs))
    if (name !== "chart") expect((job as { needs?: string[] }).needs ?? []).not.toContain("chart");
  expect(JSON.stringify(chart)).not.toMatch(/:latest|personal-manifest|personal\.json|release-tag/);
  expect(chart.needs).toEqual(["images-plan", "images-publish"]);
  expect(chart.if).toBe(
    "github.ref == 'refs/heads/main' && needs.images-plan.outputs.push == 'true'",
  );
  expect(chart.permissions).toEqual({ contents: "read", packages: "write" });
  expect(JSON.stringify(chart)).toContain("needs.images-plan.outputs.version");
  expect(JSON.stringify(chart)).toContain("helm push");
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
