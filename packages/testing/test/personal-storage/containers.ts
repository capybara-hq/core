import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect } from "vitest";
import type { ObjectCommand } from "../../src/isolation/replica-ops.js";
import { waitFor } from "../../src/kernel-helpers.js";
import type { Gateway } from "../storage-gateway.js";
import { commandFailure, diagnostic, refusal, safeReport } from "./diagnostics.ts";
import { fixture } from "./fixture.js";

const run = promisify(execFile);
const docker = async (...args: string[]) =>
  (
    await run("docker", args, {
      timeout: args[0] === "build" ? 90000 : 30000,
      maxBuffer: 4 * 1024 * 1024,
    })
  ).stdout.trim();
// Register before the CLI call: a timeout can lose the reply after the daemon
// created the resource. Both the random name and this deployment label must match.
export async function createOwned(
  cleanup: AsyncDisposableStack,
  execute: typeof docker,
  kind: "image" | "container" | "volume",
  name: string,
  label: string,
  args: string[],
  tail: string[] = [],
) {
  const format = {
    image: "{{.Repository}}:{{.Tag}}",
    container: "{{.Names}}",
    volume: "{{.Name}}",
  }[kind];
  cleanup.defer(async () => {
    const names = await execute(
      kind,
      "ls",
      ...(kind === "container" ? ["--all"] : []),
      "--filter",
      `label=${label}`,
      "--format",
      format,
    );
    if (names.split("\n").includes(name))
      await execute(kind, "rm", ...(kind === "container" ? ["-fv"] : []), name);
  });
  await execute(
    ...args,
    "--label",
    label,
    ...(kind === "image" ? ["-t", name] : kind === "container" ? ["--name", name] : [name]),
    ...tail,
  );
  return name;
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
  "--memory-swap",
  "201326593",
  "--cpu-period",
  "10000",
  "--cpu-quota",
  "5000",
  "--ulimit",
  "nofile=128:128",
  "--ulimit",
  "core=0:0",
];
export type Fault = "absent" | "wrong role" | "wrong pin" | "legacy" | "endpoint" | "revoked";
interface Startup {
  port?: number;
  refusal?: string;
  setup?: string;
  listened: boolean;
}
export function assertRefusal(fault: Fault, startup: Startup) {
  expect(startup.listened).toBe(false);
  expect(startup.port).toBeUndefined();
  // The host exposes the setup phase for missing/mismatched HELLOs. A
  // legacy supervisor gets through registration but cannot prove liveness.
  const refused = {
    absent: /Required object storage object-store-s3 is unavailable \(setup_failed\)/,
    "wrong role": /Required object storage object-store-s3 is unavailable \(setup_failed\)/,
    "wrong pin": /Required object storage object-store-s3 is unavailable \(setup_failed\)/,
    legacy: /Object storage readiness failed during grant_unverified/,
    endpoint: /Object storage readiness failed during backend/,
    revoked: /Personal storage profile needs an approved required installation/,
  };
  expect(startup.refusal).toMatch(refused[fault]);
}
export type Replica = Awaited<ReturnType<Launch>>;
type Launch = Awaited<ReturnType<typeof images>>["launch"];

export function roleMounts(dir: string, socketDir: string) {
  return [
    "--mount",
    `type=bind,src=${socketDir},dst=/var/run/postgresql,readonly`,
    "-v",
    `${process.cwd()}:/repo:ro`,
    "-v",
    `${dir}/bootstrap.json:/repo/packages/kernel/bootstrap.json:ro`,
    "-v",
    `${dir}/bootstrap:/bootstrap:ro`,
  ];
}
export function slotMount(volume: string) {
  return ["--mount", `type=volume,src=${volume},dst=/ipc,readonly`];
}

export async function images(dir: string, cleanup: AsyncDisposableStack) {
  const { identity, candidate, review } = await fixture(dir);
  const deployment = randomUUID();
  const label = `ps6=${deployment}`;
  const image = `ps6-${deployment}`;
  await writeFile(join(dir, "app/identity.json"), JSON.stringify(identity));
  await writeFile(join(dir, ".dockerignore"), "*\n!Dockerfile\n!app\n!legacy.c\n!docker\n");
  await run(process.execPath, ["packages/testing/test/personal-storage/build.mjs", dir], {
    timeout: 30000,
  });
  for (const target of ["personal-store", "legacy"]) {
    const tag = `${image}:${target}`;
    await createOwned(cleanup, docker, "image", tag, label, ["build", "--target", target], [dir]);
  }
  const current = `${image}:personal-store`;
  async function launch(
    resources: AsyncDisposableStack,
    config: Record<string, unknown>,
    net: Gateway["net"],
    socketDir: string,
    fault?: Fault,
    traceRole?: "A" | "B",
    injection?: import("./proof-control.ts").Injection,
    destroy = false,
  ) {
    if (fault === "wrong pin") await writeFile(join(dir, "wrong-tree"), "0".repeat(64));
    const mounts: string[] = [];
    const slots = new Map<string, string>();
    const own = (...args: string[]) =>
      createOwned(resources, docker, "container", `ps6-${randomUUID()}`, label, ["create"], args);
    for (const kind of ["control", "standard"]) {
      const volume = await createOwned(resources, docker, "volume", `ps6-${randomUUID()}`, label, [
        "volume",
        "create",
      ]);
      const mount = `type=volume,src=${volume},dst=`;
      mounts.push("--mount", `${mount}/run/capybara/personal-store/${kind}`);
      await createOwned(
        resources,
        docker,
        "container",
        `ps6-${randomUUID()}`,
        label,
        ["run", "--rm"],
        [
          "--network",
          "none",
          "--mount",
          `${mount}/ipc`,
          "--user",
          "0",
          "--entrypoint",
          "sh",
          current,
          "-c",
          "chmod 700 /ipc && chown 10001:10001 /ipc",
        ],
      );
      if (fault === "absent" && kind === "control") continue;
      const tag = fault === "legacy" ? `${image}:legacy` : current;
      const pin = fault === "wrong pin" ? ["-v", `${dir}/wrong-tree:/app/treeDigest:ro`] : [];
      const id = await own(
        ...limits,
        ...pin,
        ...slotMount(volume),
        tag,
        deployment,
        fault === "wrong role" ? "worker" : "api",
        kind,
      );
      await docker("start", id);
      slots.set(kind, id);
    }
    // Pin the role to a different filesystem namespace for each socket pair.
    const id = await own(
      "-i",
      "--network",
      "host",
      "--pull",
      "never",
      "--entrypoint",
      "node",
      ...roleMounts(dir, socketDir),
      ...mounts,
      current,
      ...(traceRole
        ? ["--import", "/repo/packages/testing/test/personal-storage/proof-preload.ts"]
        : []),
      "/repo/packages/testing/test/personal-storage/role.mjs",
      ...(destroy ? ["credential_destroy"] : []),
    );
    const child = spawn("docker", ["start", "-ai", id], { stdio: ["pipe", "pipe", "pipe"] });
    let category = "unknown failure";
    child.stderr.on("data", (chunk: Buffer) => {
      const reason = diagnostic(chunk.toString());
      if (reason !== "unknown failure") category = reason;
    });
    child.on("error", () => {
      category = "spawn failed";
      child.stdout.destroy();
    });
    child.stdin.on("error", () => child.kill());
    resources.defer(() => {
      child.stdin.end();
      child.kill();
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    // Commands are sequential per kernel. Held transfers continue inside replicaOps.
    let finalized = false;
    async function ask<T>(op: string, arg?: unknown): Promise<T> {
      if (finalized) throw Error("Closed role channel");
      child.stdin.write(`${JSON.stringify({ op, arg })}\n`);
      const timer = setTimeout(() => {
        category = "timeout";
        child.kill();
      }, 60000);
      try {
        for (;;) {
          const line = await lines.next();
          if (line.done)
            throw new Error(`Personal role exited before replying to ${op} (${category})`);
          if (!line.value.startsWith("PS6 ")) continue;
          let result: { value: T; error?: string };
          try {
            result = JSON.parse(line.value.slice(4));
          } catch {
            throw new Error("Malformed role response");
          }
          if (result.error) throw new Error(commandFailure(result.error));
          return result.value;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    const startup = await ask<Startup>("start", {
      ...(traceRole && { traceRole }),
      ...(traceRole === "A" && injection && { injection }),
      config: {
        ...config,
        deployment: { id: deployment },
        bootstrap: { approvedReviews: fault === "revoked" ? [] : [review.hash] },
      },
      net,
    });
    const processes = async (kind: string) =>
      (await docker("top", slots.get(kind) ?? "missing", "-eo", "pid")).split("\n").length - 1;
    const idle = async () => {
      for (const kind of slots.keys())
        await waitFor(
          async () => (await processes(kind)) === 1,
          10000,
          `${kind} to retire all workers`,
          200,
        );
    };
    if (startup.refusal !== undefined)
      startup.refusal = refusal(startup.refusal) ?? safeReport(startup.refusal);
    if (startup.setup !== undefined) startup.setup = safeReport(startup.setup);
    if (fault) {
      assertRefusal(fault, startup);
      await idle();
    } else {
      expect(startup.refusal, startup.setup).toBeUndefined();
      expect(startup.listened).toBe(true);
      expect(startup.port).toBeGreaterThan(0);
      expect(await ask("admission")).toMatchObject({
        tier: "isolated",
        digest: identity.treeDigest,
        ready: true,
      });
      expect(await processes("standard")).toBe(2);
    }
    return {
      ask,
      async proof() {
        if (!traceRole || finalized) throw Error("Unavailable diagnostic role");
        finalized = true;
        const { finalTrace } = await import("./proof-read.ts");
        child.stdin.write('{"op":"proof"}\n{"op":"proofEnd"}\n');
        return finalTrace(
          traceRole,
          lines,
          () => {
            child.stdin.end();
            child.stdout.destroy();
          },
          destroy,
        );
      },
      idle,
      port: startup.port,
      objects: (arg: ObjectCommand) => ask("objects", arg),
      async lose() {
        const slot = slots.get("standard") ?? "missing";
        await docker("kill", slot);
        expect(await docker("inspect", "--format", "{{.State.Running}}", slot)).toBe("false");
        slots.delete("standard");
        await idle();
      },
      async readiness() {
        const response = await fetch(`http://127.0.0.1:${startup.port}/readyz`, {
          signal: AbortSignal.timeout(3000),
        });
        const body = (await response.json()) as { storage?: string };
        return { status: response.status, storage: body.storage };
      },
    };
  }
  return { launch, revision: { version: candidate.version, sha512: candidate.sha512 } };
}
