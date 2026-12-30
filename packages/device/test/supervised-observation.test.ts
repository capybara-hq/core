import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_SERVICE_PLACEMENT_ENV, deviceServiceFilesDigest } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { ConsentStore } from "../src/consent/consent-store.js";
import { HostConsent } from "../src/services/host-consent.js";
import { Placements } from "../src/services/placements.js";
import { type ServiceLauncher, ServiceSupervisor } from "../src/services/supervisor.js";
import { bytes, echoLauncher } from "./service-fixture.js";

const name = "local-agents.agents";
const files = { "main.js": bytes("// local agent") };
const digest = deviceServiceFilesDigest(files);
const signal = () => AbortSignal.timeout(10000);
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

type Sample = { socket: Socket; placementId: string; digest: string; isCurrent(): boolean };
async function fixture(
  mode: "on" | "off" | "no-token" | "no-socket" | "bad-start" = "on",
  readDigest?: string,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cap-obs-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const deviceDir = join(root, "d");
  const workspace = join(deviceDir, "workspace");
  const conn = join(root, "c");
  await mkdir(workspace, { recursive: true });
  await mkdir(conn, { mode: 0o700 });
  const consent = new ConsentStore(conn);
  consent.set("hostServices", true);
  const echo = echoLauncher();
  const machine: { id?: string } = { id: randomUUID() };
  const placements = new Placements(deviceDir);
  let launchToken = "";
  const sockets: Socket[] = [];
  const retire = vi.fn();
  const attachService = vi.fn((input: Sample) => () => retire(input));
  const readDetach = vi.fn();
  const readAttach = vi.fn((_input: Sample & { launchId: string }) => readDetach);
  const beforeStop = vi.fn();
  const launcher: ServiceLauncher = {
    async launch(req, abort) {
      const token = randomUUID().replaceAll("-", "");
      req.verifyBeforeSpawn?.();
      if (mode !== "no-token") req.hostLifecycle?.begin(token);
      launchToken = token;
      const proc = await echo.launcher.launch(req, abort);
      const socket = new Socket();
      sockets.push(socket);
      const exited = proc.exited.then((v) => {
        if (mode !== "no-token") req.hostLifecycle?.confirmExit(req.name, token);
        return v;
      });
      if (mode === "bad-start") consent.set("hostServices", false);
      return {
        ...proc,
        ...(req.localReadPlacementId && mode !== "no-socket" && { localSessionRead: new Socket() }),
        exited,
        ...(mode !== "no-socket" && { localObservation: socket }),
        stop(graceMs) {
          beforeStop();
          return proc.stop(graceMs);
        },
      };
    },
  };
  const supervisor = new ServiceSupervisor({
    deviceDir,
    machineId: () => machine.id,
    workspace,
    launcher: () => echo.launcher,
    hostLauncher: () => launcher,
    hostConsent: new HostConsent(consent),
    hostConsentWatch: false,
    ...(readDigest && {
      localSessionRead: { daemonDigest: readDigest, attachService: readAttach },
    }),
    socketAliasRoot: join(root, "a"),
    ...(mode !== "off" && { localObservation: { attachService } }),
  });
  cleanups.push(async () => {
    await supervisor.stopAll({ includeHost: true });
    for (const socket of sockets) socket.destroy();
  });
  const placementId = randomUUID();
  const ensure = (generation = 1, id: string = placementId, key = name) =>
    supervisor.ensure(
      { name: key, entry: "main.js", args: [], files, host: true },
      undefined,
      signal(),
      { placement: { generation, placementId: id } },
    );
  function attached(index = 0) {
    const item = attachService.mock.calls[index]?.[0];
    if (!item) throw Error("Expected observation attachment");
    return item;
  }
  return {
    attached,
    readAttach,
    readDetach,
    machine,
    markExited: () => placements.confirmExit(name, launchToken),
    consent,
    ensure,
    attachService,
    retire,
    beforeStop,
    supervisor,
    echo,
    sockets,
    placementId,
  };
}

it("attaches only after the exact host launch is ready and detaches before replacement", async () => {
  const f = await fixture();
  expect(f.attachService).not.toHaveBeenCalled();
  await f.ensure();
  const first = f.attached();
  expect(f.echo.calls[0]?.localObservationPlacementId).toBe(f.placementId);
  expect(f.echo.calls[0]?.env[DEVICE_SERVICE_PLACEMENT_ENV]).toBe(f.placementId);
  expect(first.socket).toBe(f.sockets[0]);
  expect(first.placementId).toBe(f.placementId);
  expect(first.digest).toBe(digest);
  expect(first.isCurrent()).toBe(true);
  await f.ensure();
  expect(f.attachService).toHaveBeenCalledTimes(1);
  const next = randomUUID();
  await f.ensure(2, next);
  expect(f.retire).toHaveBeenCalledBefore(f.beforeStop);
  expect(f.retire).toHaveBeenCalledExactlyOnceWith(first);
  expect(first.isCurrent()).toBe(false);
  const second = f.attached(1);
  expect(second.placementId).toBe(next);
  f.sockets[0]?.emit("close");
  expect(second.isCurrent()).toBe(true);
  expect(f.retire).toHaveBeenCalledTimes(1);
  f.echo.exitAll(0);
  await f.supervisor.exited(name);
  expect(second.isCurrent()).toBe(false);
  expect(f.retire).toHaveBeenCalledTimes(2);
  expect(f.echo.calls).toHaveLength(2);
});

it("rejects a withdrawn binding even if the owner has switched the service back on", async () => {
  const f = await fixture();
  await f.ensure();
  const input = f.attached();
  f.consent.set("hostServices", false);
  f.consent.set("hostServices", true);
  expect(input.isCurrent()).toBe(false);
  await f.supervisor.stopRevokedHostServices();
  expect(f.retire).toHaveBeenCalledExactlyOnceWith(input);
  expect(f.echo.calls).toHaveLength(1);
});

it("withdraws a closed channel without restarting or stopping the service", async () => {
  const f = await fixture();
  await f.ensure();
  const input = f.attached();
  input.socket.destroy();
  expect(input.isCurrent()).toBe(false);
  await vi.waitFor(() => expect(f.retire).toHaveBeenCalledTimes(1));
  await f.ensure();
  expect(f.echo.calls).toHaveLength(1);
  expect(f.echo.stopped).toBe(0);
  expect(f.attachService).toHaveBeenCalledTimes(1);
  await f.supervisor.stop(name, signal());
  expect(f.retire).toHaveBeenCalledTimes(1);
});

it.each(["off", "no-token", "no-socket"] as const)(
  "does not infer support from the service name (%s)",
  async (mode) => {
    const f = await fixture(mode);
    expect((await f.ensure()).state).toBe("running");
    if (mode === "off") expect(f.echo.calls[0]?.localObservationPlacementId).toBeUndefined();
    expect(f.attachService).not.toHaveBeenCalled();
  },
);

it("leaves other hosts, unqualified placements and sandboxes outside the observation path", async () => {
  const f = await fixture();
  await f.ensure(1, randomUUID(), "example.agents");
  await f.ensure(1, "legacy");
  await f.supervisor.ensure(
    { name: "example.sandbox", entry: "main.js", args: [], files },
    undefined,
    signal(),
  );
  expect(f.echo.calls).toHaveLength(3);
  for (const call of f.echo.calls) expect(call.localObservationPlacementId).toBeUndefined();
  expect(f.attachService).not.toHaveBeenCalled();
});

it("does not attach on loss of consent during launch", async () => {
  const f = await fixture("bad-start");
  await expect(f.ensure()).rejects.toThrow(/withdrawn/);
  expect(f.attachService).not.toHaveBeenCalled();
  expect(f.echo.stopped).toBe(1);
});

it("isolates attach and retirement failures from the service", async () => {
  const f = await fixture();
  f.attachService.mockImplementationOnce(() => {
    throw Error("optional channel unavailable");
  });
  expect((await f.ensure()).state).toBe("running");
  expect(f.sockets[0]?.destroyed).toBe(true);
  expect((await f.ensure(2, randomUUID())).state).toBe("running");
  f.retire.mockImplementationOnce(() => {
    throw Error("optional retirement failed");
  });
  await f.supervisor.stop(name, signal());
  expect(f.retire).toHaveBeenCalledTimes(1);
  expect(f.echo.stopped).toBe(2);
  expect(f.sockets[1]?.destroyed).toBe(true);
});

it("requires an enrolled machine and never adds a descriptor without one", async () => {
  const f = await fixture();
  delete f.machine.id;
  expect((await f.ensure()).state).toBe("running");
  expect(f.echo.calls[0]?.localObservationPlacementId).toBeUndefined();
  expect(f.attachService).not.toHaveBeenCalled();
});

it.each(["machine", "token"] as const)(
  "retires only observations after a %s mismatch with the same approved digest",
  async (kind) => {
    const f = await fixture();
    await f.ensure();
    const input = f.attached();
    if (kind === "machine") {
      f.machine.id = randomUUID();
      expect(input.isCurrent()).toBe(false);
    } else f.markExited();
    await f.supervisor.stopRevokedHostServices();
    expect(f.retire).toHaveBeenCalledExactlyOnceWith(input);
    expect(input.isCurrent()).toBe(false);
    expect(f.supervisor.status(name).state).toBe("running");
    expect(f.echo.stopped).toBe(0);
  },
);

it("clears the live guard before calling the observer's detach callback", async () => {
  const f = await fixture();
  await f.ensure();
  const check = vi.fn();
  f.retire.mockImplementationOnce((sample: Sample) => check(sample.isCurrent()));
  await f.supervisor.stop(name, signal());
  expect(check).toHaveBeenCalledExactlyOnceWith(false);
  expect(f.retire).toHaveBeenCalledBefore(f.beforeStop);
});

it("keeps a stopped service stopped when a stale observer is queried", async () => {
  const f = await fixture();
  await f.ensure();
  const old = f.attached();
  await f.supervisor.stopAll({ includeHost: true });
  expect(old.isCurrent()).toBe(false);
  expect(f.supervisor.status(name).state).toBe("stopped");
  expect(f.attachService).toHaveBeenCalledTimes(1);
  expect(f.echo.calls).toHaveLength(1);
});

it("keeps a separate read launch identity and detaches it before replacement", async () => {
  const f = await fixture("on", digest);
  await f.ensure();
  expect(f.echo.calls[0]?.localReadPlacementId).toBe(f.placementId);
  const first = f.readAttach.mock.calls[0]?.[0];
  if (!first) throw Error("Missing read attachment");
  expect(first.isCurrent()).toBe(true);
  expect(first.placementId).toBe(f.placementId);
  expect(first.digest).toBe(digest);
  f.attached().socket.destroy();
  await vi.waitFor(() => expect(f.retire).toHaveBeenCalledOnce());
  expect(first.isCurrent()).toBe(true);
  await f.ensure(2, randomUUID());
  expect(f.readDetach).toHaveBeenCalledBefore(f.beforeStop);
  expect(first.isCurrent()).toBe(false);
  expect(first.socket.destroyed).toBe(true);
  expect(f.readAttach).toHaveBeenCalledTimes(2);
  const second = f.readAttach.mock.calls[1]?.[0];
  if (!second) throw Error("Missing replacement read attachment");
  expect(second.isCurrent()).toBe(true);
  expect(second.launchId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(second.launchId).not.toBe(first.launchId);
});

it.each(["exit", "enrollment", "consent"] as const)(
  "rechecks the host read binding on %s",
  async (change) => {
    const f = await fixture("off", digest);
    await f.ensure();
    const input = f.readAttach.mock.calls[0]?.[0];
    if (!input) throw Error("Missing independent read attachment");
    expect(input.isCurrent()).toBe(true);
    if (change === "exit") f.markExited();
    if (change === "enrollment") f.machine.id = randomUUID();
    if (change === "consent") {
      f.consent.set("hostServices", false);
      f.consent.set("hostServices", true);
    }
    expect(input.isCurrent()).toBe(false);
    expect(input.socket.destroyed).toBe(true);
    expect(f.readDetach).toHaveBeenCalledOnce();
  },
);

it("requires a pinned read digest independently of the passive channel", async () => {
  const f = await fixture("on", `sha256:${"0".repeat(64)}`);
  await f.ensure();
  expect(f.echo.calls[0]?.localReadPlacementId).toBeUndefined();
  expect(f.readAttach).not.toHaveBeenCalled();
  expect(f.attached().isCurrent()).toBe(true);
});
