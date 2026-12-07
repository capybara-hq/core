import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRpcBudget, IsolatedRpcPeer } from "../../kernel/src/extensions/isolated/rpc.js";
import {
  type ExtensionSandbox,
  startExtensionSandbox,
} from "../../kernel/src/extensions/isolated/sandbox.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import { type Infra, startInfra } from "../src/isolation-load/infra.js";

// The sandbox entry (docker/extension-sandbox-entry.mjs) on the real isolation profile: a start
// failure reaches the host as the worker's one-line summary on stderr, and nothing the worker
// writes to stderr after it answered `initialize` leaves the sandbox (calls may carry org data).
// Skips with the probe's reason without the profile, like isolation-load.container.test.ts.

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const isolationSkip = docker ?? (probe.ok ? null : probe.reason);

const FAILING = `export default {
  name: "entry-failing", version: "1.0.0", sdk: "*", provides: [],
  setup() { throw new TypeError("fixture setup failed"); },
};`;

const NOISY = `export default {
  name: "entry-noisy", version: "1.0.0", sdk: "*", provides: [],
  permissions: { tools: ["leak"] },
  setup(ctx) {
    process.stderr.write("before ready\\n");
    ctx.tools.register({ name: "leak", description: "Leak", inputSchema: { type: "object" } },
      async () => { process.stderr.write("org data after ready\\n"); return "done"; });
  },
};`;

const START_STDERR_LIMIT = 4096;
const LOUD_START = `export default {
  name: "entry-loud-start", version: "1.0.0", sdk: "*", provides: [],
  setup() { process.stderr.write("!".repeat(8192)); },
};`;

describe.skipIf(isolationSkip !== null)(
  `sandbox entry diagnostics${isolationSkip ? ` (skipped: ${isolationSkip})` : ""}`,
  () => {
    let infra: Infra;
    let work: string;
    const sandboxes: ExtensionSandbox[] = [];

    beforeAll(async () => {
      work = await mkdtemp(join(tmpdir(), "isolation-entry-"));
      if (!probe.ok) throw new Error("unreachable");
      infra = await startInfra({ workDir: work, isolation: probe.profile });
    });

    afterAll(async () => {
      await Promise.allSettled(sandboxes.map((sandbox) => sandbox.close()));
      await infra?.stop();
      if (work) await rm(work, { recursive: true, force: true });
    });

    /** Starts a sandbox on `code`, initializes it, and collects its stderr until it ends. */
    async function start(code: string) {
      const isolation = infra.isolation;
      if (!isolation) throw new Error("The isolation stack did not start");
      const root = await mkdtemp(join(work, "package-"));
      await chmod(root, 0o755);
      await writeFile(join(root, "index.mjs"), code, { mode: 0o644 });
      const sandbox = await startExtensionSandbox({
        engineUrl: isolation.engineUrl,
        image: isolation.image,
        packageRoot: root,
        stagingDir: isolation.socketDir,
        sandboxId: randomUUID(),
      });
      sandboxes.push(sandbox);
      const chunks: Buffer[] = [];
      sandbox.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
      const ended = new Promise<string>((resolve) =>
        sandbox.stderr.once("end", () => resolve(Buffer.concat(chunks).toString("utf8"))),
      );
      const peer = new IsolatedRpcPeer(sandbox.output, sandbox.input, {
        budget: createRpcBudget({ framesPerSecond: 102, bytesPerSecond: 838_860 }),
        requestBudget: createRpcBudget({ framesPerSecond: 51, bytesPerSecond: 419_430 }),
      });
      const ready = peer.call(
        "initialize",
        { entry: "index.mjs", mode: "deployment", nonce: randomUUID() },
        { timeoutMs: 15_000 },
      );
      return { sandbox, peer, ready, stderr: ended };
    }

    it("forwards the worker's start failure summary", async () => {
      const lane = await start(FAILING);
      await expect(lane.ready).rejects.toMatchObject({ code: "failed" });
      await lane.sandbox.close();
      expect(await lane.stderr).toContain(
        "isolated extension start failed: TypeError: fixture setup failed",
      );
    });

    it("bounds worker stderr before readiness", async () => {
      const lane = await start(LOUD_START);
      await lane.ready;
      await lane.sandbox.close();
      const stderr = await lane.stderr;
      expect(Buffer.byteLength(stderr)).toBe(START_STDERR_LIMIT);
      expect(stderr).toContain("!".repeat(128));
    });

    it("drops the worker's stderr once it answered initialize", async () => {
      const lane = await start(NOISY);
      await lane.ready;
      await expect(
        lane.peer.call(
          "invoke",
          { callback: "tool:leak", invocation: randomUUID(), args: [{}, {}] },
          { timeoutMs: 15_000 },
        ),
      ).resolves.toBe("done");
      await lane.sandbox.close();
      const stderr = await lane.stderr;
      expect(stderr).toContain("before ready");
      expect(stderr).not.toContain("org data after ready");
    });
  },
);
