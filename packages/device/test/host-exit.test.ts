import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { DEVICE_SERVICE_SOCKET_ENV } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { ConsentStore } from "../src/consent/consent-store.js";
import { HostConsent } from "../src/services/host-consent.js";
import {
  hostServiceLauncher,
  readProcessTable,
  sweepHostLeftovers,
} from "../src/services/host-launcher.js";
import { serveServiceOp } from "../src/services/ops.js";
import { Placements } from "../src/services/placements.js";
import { ServiceSupervisor } from "../src/services/supervisor.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const KEY = "ext.agents";
const signal = () => new AbortController().signal;
const hostStop = {
  service: KEY,
  placementId: "p",
  machineId: "01234567-89ab-4abc-8123-456789abcdef",
};
const stopHost = { op: "service.stopHost", ...hostStop };
function hostEnsure(source: string, placement = { generation: 1, placementId: "p" }) {
  return {
    op: "service.ensure",
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
    host: true,
    placement,
    spec: {
      name: KEY,
      entry: "main.cjs",
      args: [],
      files: { "main.cjs": Buffer.from(source).toString("base64") },
    },
  };
}

async function fixture(onSpawn?: (c: ChildProcess) => void) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cap-exit-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const records = join(root, "records"),
    deviceDir = join(root, "d"),
    workspace = join(deviceDir, "workspace");
  await mkdir(workspace, { recursive: true });
  const consent = new ConsentStore(root);
  consent.set("hostServices", true);
  const ledger = new Placements(deviceDir);
  const open = () => {
    const supervisor = new ServiceSupervisor({
      deviceDir,
      workspace,
      launcher: () => undefined,
      hostConsent: new HostConsent(consent),
      hostConsentWatch: false,
      socketAliasRoot: join(root, "a"),
      hostLauncher: () =>
        hostServiceLauncher({
          recordDir: records,
          loginEnv: async () => ({}),
          ...(onSpawn && { onSpawn }),
        }),
      verifyHostExit: (service) =>
        sweepHostLeftovers(records, {
          ...(service && { service }),
          confirmExit: (name, token) => ledger.confirmExit(name, token),
        })?.length === 0,
    });
    cleanups.push(() => supervisor.stopAll({ includeHost: true, signal: signal() }));
    return supervisor;
  };
  return { root, ledger, records, open, supervisor: open() };
}

it("gates entry across a crash before registration and keeps missing evidence owed", async () => {
  let child: ChildProcess | undefined;
  const { root, ledger, open, supervisor } = await fixture((c) => {
    child = c;
    throw Error("crash before registration");
  });
  const marker = join(root, "released");
  try {
    const response = await serveServiceOp(
      supervisor,
      hostEnsure(`require("node:fs").writeFileSync(${JSON.stringify(marker)},"ran")`),
      signal(),
    );
    expect(response).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("crash before registration") },
    });
    expect(child?.pid).toBeDefined();
    expect(ledger.read(KEY)?.launch).toMatchObject({
      token: expect.any(String),
    });
    const restart = open();
    for (const body of [
      stopHost,
      hostEnsure("// replacement", { generation: 2, placementId: "next" }),
    ])
      expect(await serveServiceOp(restart, body, signal())).toMatchObject({ ok: false });
    expect(ledger.read(KEY)?.placementId).toBe("p");
    await expect(restart.stopHosts(signal())).rejects.toThrow(/unverified/);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const ended = new Promise((resolve) => child?.once("exit", resolve));
      (child.stdio[3] as Writable).destroy();
      await ended;
    }
  }
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
});
it("keeps a host helper in another group owed across leader exit, restart and retry", async () => {
  const { root, records, ledger, open, supervisor } = await fixture();
  const marker = join(root, "helper");
  const helper =
    "import os,signal; os.setpgrp(); signal.alarm(120); print(os.getpid(),flush=True); signal.pause()";
  const source = `
const child = require("node:child_process").spawn("/usr/bin/python3",["-I","-S","-c",${JSON.stringify(helper)}],{env:{},stdio:["ignore","pipe","ignore"]});
child.stdout.once("data",pid=>{
  require("node:fs").writeFileSync(${JSON.stringify(marker)},pid);
  require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});
});`;
  let pid: number | undefined;
  try {
    const launched = await serveServiceOp(supervisor, hostEnsure(source), signal());
    if (!launched.ok) throw Error(launched.error.message);
    pid = Number(readFileSync(marker, "utf8"));
    expect(readProcessTable(pid)[0]?.pgid).toBe(pid);
    expect(await serveServiceOp(supervisor, stopHost, signal())).toMatchObject({ ok: false });
    expect(ledger.read(KEY)?.launch).toMatchObject({ token: expect.any(String) });
    expect(JSON.parse(readFileSync(join(records, KEY + ".json"), "utf8")).tracked).toContain(pid);
    const restart = open();
    expect(await serveServiceOp(restart, stopHost, signal())).toMatchObject({
      ok: false,
    });
    expect(readProcessTable(pid)[0]?.pgid).toBe(pid);
    process.kill(pid, "SIGKILL");
    await vi.waitFor(() => expect(() => process.kill(pid as number, 0)).toThrow());
    pid = undefined;
    expect(await serveServiceOp(restart, stopHost, signal())).toEqual({
      ok: true,
      result: hostStop,
    });
    expect(ledger.read(KEY)).toMatchObject({ launch: "exited", retiredCurrent: true });
  } finally {
    if (pid && pid > 1)
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
  }
});
