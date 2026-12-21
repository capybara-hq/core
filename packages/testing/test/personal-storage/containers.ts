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
import { fixture } from "./fixture.js";

const run = promisify(execFile);
const docker = async (...args: string[]) =>
  (
    await run("docker", args, {
      timeout: args[0] === "build" ? 90000 : 30000,
      maxBuffer: 4 * 1024 * 1024,
    })
  ).stdout.trim();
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

export async function images(dir: string, cleanup: AsyncDisposableStack) {
  const { identity, candidate, review } = await fixture(dir);
  const deployment = randomUUID();
  const image = `ps6-${deployment}`;
  await writeFile(join(dir, "app/identity.json"), JSON.stringify(identity));
  await writeFile(join(dir, ".dockerignore"), "*\n!Dockerfile\n!app\n!legacy.c\n!docker\n");
  await run(process.execPath, ["packages/testing/test/personal-storage/build.mjs", dir], {
    timeout: 30000,
  });
  for (const target of ["personal-store", "legacy"]) {
    const tag = `${image}:${target}`;
    await docker("build", "--target", target, "-t", tag, dir);
    cleanup.defer(async () => {
      await docker("image", "rm", tag);
    });
  }
  const current = `${image}:personal-store`;
  async function launch(
    resources: AsyncDisposableStack,
    config: Record<string, unknown>,
    net: Gateway["net"],
    fault?: Fault,
  ) {
    if (fault === "wrong pin") await writeFile(join(dir, "wrong-tree"), "0".repeat(64));
    const mounts: string[] = [];
    const slots = new Map<string, string>();
    const own = async (...args: string[]) => {
      const id = await docker("create", "--label", `ps6=${deployment}`, ...args);
      resources.defer(async () => {
        await docker("rm", "-fv", id);
      });
      return id;
    };
    for (const kind of ["control", "standard"]) {
      const volume = await docker(
        "volume",
        "create",
        "--label",
        `ps6=${deployment}`,
        `ps6-${randomUUID()}`,
      );
      resources.defer(async () => {
        await docker("volume", "rm", volume);
      });
      const mount = `type=volume,src=${volume},dst=`;
      mounts.push("--mount", `${mount}/run/capybara/personal-store/${kind}`);
      await docker(
        "run",
        "--rm",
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
      );
      if (fault === "absent" && kind === "control") continue;
      const tag = fault === "legacy" ? `${image}:legacy` : current;
      const pin = fault === "wrong pin" ? ["-v", `${dir}/wrong-tree:/app/treeDigest:ro`] : [];
      const id = await own(
        ...limits,
        ...pin,
        "--mount",
        `${mount}/ipc,readonly`,
        tag,
        deployment,
        fault === "wrong role" ? "worker" : "api",
        kind,
      );
      await docker("start", id);
      slots.set(kind, id);
    }
    // Pin the role to a different filesystem namespace for each socket pair.
    const root = "/repo";
    const id = await own(
      "-i",
      "--network",
      "host",
      "--pull",
      "never",
      "--entrypoint",
      "node",
      "-v",
      `${process.cwd()}:${root}:ro`,
      "-v",
      `${dir}/bootstrap.json:/repo/packages/kernel/bootstrap.json:ro`,
      "-v",
      `${dir}/bootstrap:/bootstrap:ro`,
      ...mounts,
      current,
      "/repo/packages/testing/test/personal-storage/role.mjs",
    );
    const child = spawn("docker", ["start", "-ai", id], { stdio: ["pipe", "pipe", "ignore"] });
    child.on("error", () => child.stdout.destroy());
    child.stdin.on("error", () => child.kill());
    resources.defer(() => {
      child.stdin.end();
      child.kill();
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    // Commands are sequential per kernel. Held transfers continue inside replicaOps.
    async function ask<T>(op: string, arg?: unknown): Promise<T> {
      child.stdin.write(`${JSON.stringify({ op, arg })}\n`);
      const timer = setTimeout(() => child.kill(), 60000);
      try {
        for (;;) {
          const line = await lines.next();
          if (line.done) throw new Error(`Personal role exited before replying to ${op}`);
          if (!line.value.startsWith("PS6 ")) continue;
          const result = JSON.parse(line.value.slice(4));
          if (result.error) throw new Error(result.error);
          return result.value;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    const startup = await ask<Startup>("start", {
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
    if (fault) {
      assertRefusal(fault, startup);
      await idle();
    } else {
      expect(startup.refusal).toBeUndefined();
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
