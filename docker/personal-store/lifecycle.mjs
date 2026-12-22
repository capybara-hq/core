// Build the actual native and runtime stages with a synthetic release package.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personalStorageTreeDigest } from "../../packages/kernel/dist/extensions/isolated/personal-store/identity.js";
import { bundle } from "./build.mjs";

const require = createRequire(new URL("../../packages/kernel/package.json", import.meta.url));
const { build } = require("esbuild");
const dir = "docker/personal-store";
async function prepare(context) {
  const app = join(context, "app");
  const entry = "index.mjs";
  const outfile = join(app, "extension", entry);
  await build({
    entryPoints: ["packages/testing/fixtures/extensions/isolation-object-store/src/index.ts"],
    format: "esm",
    platform: "node",
    outfile,
    // An observable import in normal lanes, a spontaneous worker exit in the exit lane.
    banner: {
      js: 'process.stdout.write("!");if(process.argv[3]==="eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")process.stdin.once("data",()=>process.exit(42));',
    },
  });
  const hash = createHash("sha256").update(readFileSync(outfile)).digest("hex");
  const treeDigest = personalStorageTreeDigest(new Map([[entry, hash]]));
  writeFileSync(join(app, "treeDigest"), treeDigest);
  await bundle(app, { entry, treeDigest });
  cpSync(dir, join(context, dir), { recursive: true });
  const source = readFileSync("docker/kernel.Dockerfile", "utf8");
  const start = source.indexOf("FROM sources AS personal-package");
  const end = source.indexOf("\nFROM ", start + 1);
  assert(start > 0 && end > start);
  const dockerfile =
    source.slice(0, start) +
    "FROM scratch AS personal-package\nCOPY app /personal-out\n" +
    source.slice(end);
  writeFileSync(join(context, "Dockerfile"), dockerfile.replace(/^# syntax=.*\n/, ""));
}

function docker(args, input) {
  return execFileSync("docker", args, {
    input,
    stdio: "pipe",
    encoding: "utf8",
    timeout: args[0] === "build" ? 300000 : 30000,
  }).trim();
}
const limits = [
  "--network",
  "none",
  "--ipc",
  "none",
  "--read-only",
  "--pull",
  "never",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--pids-limit",
  "32",
  "--memory",
  "192m",
  "--cpu-period",
  "10000",
  "--cpu-quota",
  "5000",
  "--ulimit",
  "nofile=128:128",
  "--ulimit",
  "core=0:0",
];
const swap = ["--memory-swap", "201326593"];
function exercise(image, slot) {
  const volume = `ps2-${randomUUID()}`;
  docker(["volume", "create", volume]);
  const mount = `type=volume,src=${volume},dst=/ipc`;
  try {
    docker([
      "run",
      "--rm",
      "--network",
      "none",
      "--mount",
      mount,
      "--entrypoint",
      "sh",
      "--user",
      "0",
      image,
      "-c",
      "chmod 700 /ipc && chown 10001:10001 /ipc",
    ]);
    const launch = ["--mount", `${mount},readonly`, image, "trial", "api", slot];
    // With a non-zero swap limit PID 1 must fail on the exact cgroup check.
    const line =
      readFileSync(join(dir, "slot.c"), "utf8")
        .split("\n")
        .findIndex((s) => s.includes("memory.swap.max")) + 1;
    const invalid = docker(["create", ...limits, "--memory-swap", "211812352", ...launch]);
    try {
      assert.throws(
        () => docker(["start", "-a", invalid]),
        (e) => e.status === 61 && e.stderr.includes(`slot check failed line ${line} errno`),
      );
    } finally {
      docker(["rm", "-fv", invalid]);
    }
    const id = docker(["run", "-d", ...limits, ...swap, ...launch]);
    try {
      // Before role admission and after final reconciliation only PID 1 may remain.
      const onlySupervisor = () =>
        assert(docker(["top", id, "-eo", "pid"]).split("\n").length === 2);
      onlySupervisor();
      const peer = readFileSync(join(dir, "lifecycle-peer.mjs"), "utf8");
      docker(
        [
          "run",
          "--rm",
          "-i",
          ...limits,
          ...swap,
          "--mount",
          mount,
          "--entrypoint",
          "node",
          image,
          "--input-type=module",
          "-",
          slot,
        ],
        peer,
      );
      assert(docker(["inspect", "-f", "{{.State.Running}}", id]) === "true");
      onlySupervisor();
      console.log(slot, "passed");
    } finally {
      docker(["rm", "-fv", id]);
    }
  } finally {
    docker(["volume", "rm", volume]);
  }
}
const context = mkdtempSync(join(tmpdir(), "ps2-"));
try {
  await prepare(context);
  const image = docker([
    "build",
    "-q",
    "--label",
    `ps2=${randomUUID()}`,
    "--target",
    "personal-store",
    "--network=none",
    context,
  ]);
  try {
    for (const slot of ["control", "standard"]) exercise(image, slot);
  } finally {
    docker(["image", "rm", image]);
  }
} finally {
  rmSync(context, { recursive: true, force: true });
}
