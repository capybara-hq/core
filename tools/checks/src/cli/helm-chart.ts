import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { checkChart } from "../helm-chart.js";

process.chdir(fileURLToPath(new URL("../../../../", import.meta.url)));
const chart = "docker/helm/capybara";
const base = ["-f", `${chart}/ci/default-values.yaml`];
const isolated = [...base, "-f", `${chart}/ci/isolation-values.yaml`];
const matrix = {
  default: base,
  hpa: [...base, "-f", `${chart}/ci/hpa-values.yaml`],
  test: ["-f", "docker/helm/test/values-test.yaml"],
  gvisor: [...isolated, "--set", "devices.enabled=false"],
  devices: isolated,
  external: [
    ...isolated,
    "--set",
    "isolation.installClusterObjects=false",
    "--set",
    "secrets.dbMigrationUrl.existingSecret=owner-only",
  ],
};
for (const [name, args] of Object.entries(matrix)) {
  execFileSync("helm", ["lint", "--strict", chart, ...args], { stdio: "inherit" });
  const rendered = execFileSync(
    "helm",
    ["template", "capybara", chart, "--namespace", "capybara", ...args],
    { encoding: "utf8" },
  );
  const docs = parseAllDocuments(rendered).map((d) => {
    if (d.errors.length) throw d.errors[0];
    return d.toJS();
  });
  if (!docs.length) throw Error("Empty chart");
  const errors = checkChart(docs, {
    name: name === "external" ? "owner-only" : "capybara-db",
    key: "migration-url",
  });
  if (errors.length) throw Error(`${name}: ${errors.join("\n")}`);
  if (
    ["default", "test", "hpa"].includes(name) &&
    readFileSync(`${chart}/tests/snapshots/${name}.yaml`, "utf8") !== rendered
  )
    throw Error(`Stale Helm snapshot: ${name}`);
  if (process.argv.includes("--schemas"))
    for (const version of ["1.30.0", "master"])
      execFileSync("kubeconform", ["-strict", "-summary", "-kubernetes-version", version], {
        input: rendered,
        stdio: ["pipe", "inherit", "inherit"],
      });
}
for (const command of [["generate.mjs", "--check"], ["verify.mjs"]]) {
  execFileSync(
    "pnpm",
    [
      "exec",
      "tsx",
      "--tsconfig",
      "packages/kernel/tsconfig.json",
      `docker/helm/admission/${command[0]}`,
      ...command.slice(1),
    ],
    { stdio: "inherit" },
  );
}
