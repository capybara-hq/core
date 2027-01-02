import { createPublicKey, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { existsSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  decodeLocalRestartMachineFrame,
  encodeLocalRestartKernelFrame,
  type LocalRestartChallenge,
  localRestartProofBytes,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { currentBootId, readBootId } from "../src/boot-id.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { DebtKeys } from "../src/debt-keys.js";
import { createRestartResponder, type RestartLink } from "../src/restart-responder.js";
import { HostConsent } from "../src/services/host-consent.js";
import { hostSessions, readProcesses } from "../src/services/host-launcher/process-scan.js";
import { ServiceSupervisor } from "../src/services/supervisor.js";
import { setFsForTest, writeCredential, writePrivate } from "../src/state.js";
import { nextBoot, oldBoot, probeFixture, token } from "./restart-fixture.js";

vi.mock("../src/boot-id.js", async (original) => ({
  ...(await original<typeof import("../src/boot-id.js")>()),
  currentBootId: vi.fn(),
  readBootId: vi.fn(),
}));
vi.mock("../src/services/host-launcher/process-scan.js", async (original) => ({
  ...(await original<typeof import("../src/services/host-launcher/process-scan.js")>()),
  readProcesses: vi.fn(),
  hostSessions: vi.fn(),
}));

const cap = 8192;
const wire = (c: LocalRestartChallenge) => encodeLocalRestartKernelFrame(c, cap);
const row = { pid: 42, ppid: 1, pgid: 42, sid: 42 };
function fixture() {
  const f = probeFixture();
  const {
    source: { stateDir, cred },
    prepare,
  } = f;
  const store = new ConsentStore(stateDir, cred.credential);
  store.initialize(false, true, cred.credential);
  const { epoch, revision } = store.readFile();
  const state = { at: 1000, tick: 10, connected: true, valid: true, boot: nextBoot.toUpperCase() };
  vi.mocked(readBootId).mockImplementation(() => state.boot);
  vi.mocked(currentBootId).mockImplementation(() => state.boot);
  vi.mocked(readProcesses)
    .mockReset()
    .mockResolvedValue([{ pid: 42, text: "fixture" }]);
  vi.mocked(hostSessions).mockReset().mockResolvedValue([row]);
  const services = new ServiceSupervisor({
    deviceDir: cred.dir,
    workspace: join(cred.dir, "workspace"),
    launcher: () => undefined,
    machineId: () => prepare.machineId,
    enrollment: { orgId: cred.orgId, deviceId: cred.deviceId },
    hostConsent: new HostConsent(store),
    restartInitialized: () => true,
  });
  const scope = { ...prepare.scope, epoch };
  const request = { ...prepare, scope };
  const abort = new AbortController();
  const link = {
    services,
    sendHint: vi.fn(),
    connectionId: request.connectionId,
    negotiated: true as const,
    platform: "darwin" as const,
    epoch,
    revision,
    signal: abort.signal,
    maxBytes: cap,
    current: () => state.connected,
  };
  const clock = { now: () => state.at, monotonic: () => state.tick };
  return { ...f, state, abort, link, clock, store, request };
}
function responder() {
  const f = fixture();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pin = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("hex");
  const bind = (link: RestartLink = f.link) =>
    createRestartResponder(
      {
        stateDir: f.source.stateDir,
        cred: f.source.cred,
        bootId: f.state.boot,
        machineId: f.request.machineId,
        pin,
        key: privateKey,
        valid: () => f.state.valid,
      },
      link,
      f.clock,
    );
  return { ...f, bind, respond: bind(), pin, publicKey };
}
it("binds observation and fresh confirmation to the captured exit without settling work", async () => {
  const f = responder();
  const { request, respond, publicKey, pin, state, observe, link } = f;
  const result = await respond(wire(request));
  if (!result) throw Error("Missing proof");
  expect(f.read().row.phase).toBe("captured");
  const response = decodeLocalRestartMachineFrame(result, cap);
  if (response.type !== "restart.proof") throw Error("No proof");
  expect(
    verify(
      null,
      localRestartProofBytes(request, response, pin),
      publicKey,
      Buffer.from(response.proof, "hex"),
    ),
  ).toBe(true);
  expect(Buffer.from(result).toString()).not.toContain(token);
  state.boot = nextBoot;
  const connectionId = randomUUID();
  const next = f.bind({ ...link, connectionId });
  const check = {
    ...observe,
    connectionId,
    scope: request.scope,
    nonce: randomUUID(),
    attempt: randomUUID(),
  };
  const confirmation = () => ({
    ...check,
    phase: "confirm" as const,
    reviewId: randomUUID(),
    attempt: randomUUID(),
    nonce: randomUUID(),
  });
  const retry = { ...check, nonce: randomUUID(), attempt: randomUUID() };
  const raw = await next(wire(retry));
  if (!raw) throw Error("Missing observation");
  const observed = decodeLocalRestartMachineFrame(raw, cap);
  if (observed.type !== "restart.proof") throw Error("No observation");
  expect(
    verify(
      null,
      localRestartProofBytes(retry, observed, pin),
      publicKey,
      Buffer.from(observed.proof, "hex"),
    ),
  ).toBe(true);
  const before = f.text();
  const challenge = confirmation();
  const changed = { ...confirmation(), scope: { ...challenge.scope, snapshotId: randomUUID() } };
  expect(await next(wire(changed))).toBeUndefined();
  const confirmed = await next(wire(challenge));
  if (!confirmed) throw Error("Missing fresh confirmation");
  const answer = decodeLocalRestartMachineFrame(confirmed, cap);
  if (answer.type !== "restart.proof" || answer.phase !== "confirm")
    throw Error("Missing confirm proof");
  expect(answer.reviewId).toBe(challenge.reviewId);
  expect(
    verify(
      null,
      localRestartProofBytes(challenge, answer, pin),
      publicKey,
      Buffer.from(answer.proof, "hex"),
    ),
  ).toBe(true);
  expect(await next(wire(challenge))).toBeUndefined();
  expect(await next(wire({ ...confirmation(), nonce: challenge.nonce }))).toBeUndefined();
  expect(f.text()).toBe(before);
  state.valid = false;
  expect(await next(wire(confirmation()))).toBeUndefined();
  expect(f.text()).toBe(before);
});

it("consumes attempt and nonce before yielding, even on a failed scan", async () => {
  const { request, respond, path } = responder();
  vi.mocked(readProcesses).mockRejectedValueOnce(Error("fixture"));
  const first = respond(wire(request));
  expect(await respond(wire(request))).toBeUndefined();
  expect(await first).toBeUndefined();
  expect(await respond(wire({ ...request, attempt: randomUUID() }))).toBeUndefined();
  expect(await respond(wire({ ...request, nonce: randomUUID() }))).toBeUndefined();
  expect(existsSync(path)).toBe(false);
  expect(
    await respond(wire({ ...request, nonce: randomUUID(), attempt: randomUUID() })),
  ).toBeDefined();
});
it.each([
  "wall",
  "monotonic",
  "rollback",
  "closed",
  "superseded",
  "credential",
  "revision",
] as const)("refuses %s changes during the scan", async (change) => {
  const { request, respond, path, state, abort, store } = responder();
  vi.mocked(hostSessions).mockImplementationOnce(async () => {
    if (change === "wall") state.at = request.deadline;
    if (change === "monotonic") state.tick += request.deadline - state.at;
    if (change === "rollback") state.at--;
    if (change === "closed") abort.abort();
    if (change === "superseded") state.connected = false;
    if (change === "credential") state.valid = false;
    if (change === "revision") store.set("hostServices", false);
    return [row];
  });
  expect(await respond(wire(request))).toBeUndefined();
  expect(existsSync(path)).toBe(false);
});
it("rejects wrong identities, unnegotiated, oversized and non-probe frames before scanning", async () => {
  const { request, respond, path, bind, link, observe } = responder();
  for (const changed of [
    { machineId: randomUUID() },
    { connectionId: randomUUID() },
    { bootId: nextBoot },
    { scope: { ...request.scope, epoch: "other" } },
    { scope: { ...request.scope, deviceId: "other" } },
    { scope: { ...request.scope, orgId: "other" } },
  ]) {
    expect(await respond(wire({ ...request, ...changed }))).toBeUndefined();
  }
  expect(
    await respond(
      wire({
        ...observe,
        observedBootId: oldBoot,
        bootId: nextBoot,
        phase: "confirm",
        reviewId: randomUUID(),
      }),
    ),
  ).toBeUndefined();
  expect(await respond(Buffer.from('{"type":"debt.settle"}'))).toBeUndefined();
  expect(await bind({ ...link, maxBytes: 100 })(wire(request))).toBeUndefined();
  expect(await bind({ ...link, negotiated: false })(wire(request))).toBeUndefined();
  expect(vi.mocked(readProcesses)).not.toHaveBeenCalled();
  expect(existsSync(path)).toBe(false);
});

it("refuses a proof when time expires immediately after persistence", async () => {
  const f = responder();
  const { path, request, bind, link } = f;
  await vi.waitFor(() => expect(link.sendHint).toHaveBeenCalledOnce());
  const check = bind({
    ...link,
    current: () => {
      if (existsSync(path)) f.state.at = request.deadline;
      return true;
    },
  });
  expect(await check(wire(request))).toBeUndefined();
  expect(existsSync(path)).toBe(true);
});

it("rejects duplicate keys before normalization without consuming a valid request", async () => {
  const { request, respond, path } = responder();
  const bytes = wire(request);
  const duplicate = Buffer.from(
    Buffer.from(bytes).toString().replace('{"', '{"type":"restart.challenge","'),
  );
  expect(await respond(duplicate)).toBeUndefined();
  expect(existsSync(path)).toBe(false);
  expect(await respond(bytes)).toBeDefined();
});

it("cannot use a clean supervisor return value as a substitute for a durable journal write", async () => {
  const { request, respond, path, link } = responder();
  vi.spyOn(link.services, "recordRestart").mockResolvedValueOnce(true);
  expect(await respond(wire(request))).toBeUndefined();
  expect(existsSync(path)).toBe(false);
});

function enrolled() {
  const f = fixture();
  const { cred, stateDir } = f.source;
  const keys = new DebtKeys(stateDir, cred, () => f.state.boot, vi.fn());
  const open = () => keys.open(f.state.boot);
  const first = open();
  if (!first?.program.debtCommitment) throw Error("Fixture lost its pin");
  const pin = first.program.debtCommitment;
  const id = f.request.machineId;
  const issuedAt = Date.now();
  const request = {
    ...f.request,
    issuedAt,
    deadline: issuedAt + 15000,
    scope: { ...f.request.scope, expiresAt: issuedAt + 7200000 },
  };
  const marker = join(stateDir, "continuity");
  const dir = join(stateDir, readdirSync(stateDir).find((n) => n.startsWith("debt-")) ?? "");
  const file = join(dir, readdirSync(dir).find((n) => n.endsWith(".json")) ?? "");
  return { ...f, keys, open, first, id, pin, request, marker, file };
}

it("only binds a negotiated ready once to a previously enrolled machine and its original pin", async () => {
  const { first, open, link, id, pin, request } = enrolled();
  expect(first.ready(id, link)).toBeUndefined();
  const unnegotiated = open();
  expect(unnegotiated?.ready(id)).toBeUndefined();
  expect(unnegotiated?.ready(id, link)).toBeUndefined();
  const session = open();
  const answer = session?.ready(id, link);
  if (!answer) throw Error("No responder");
  const bytes = await answer(wire(request));
  if (!bytes) throw Error("No response");
  const proof = decodeLocalRestartMachineFrame(bytes, cap);
  if (proof.type !== "restart.proof") throw Error("No proof");
  const key = createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pin, "hex").toString("base64url") },
  });
  expect(
    verify(null, localRestartProofBytes(request, proof, pin), key, Buffer.from(proof.proof, "hex")),
  ).toBe(true);
  expect(session?.ready(id, link)).toBeUndefined();
});

it.each([
  "open",
  "failed open",
  "key",
  "marker",
  "machine",
  "boot",
  "credential",
  "same login",
] as const)("invalidates a pending proof on %s replacement", async (change) => {
  const { first, open, link, id, request, keys, marker, file, path, source } = enrolled();
  first.ready(id);
  const answer = open()?.ready(id, link);
  if (!answer) throw Error("No responder");
  vi.mocked(hostSessions).mockImplementationOnce(async () => {
    if (change === "open") open();
    if (change === "failed open") keys.open(undefined);
    if (change === "key") rmSync(file);
    if (change === "marker") rmSync(marker);
    if (change === "credential")
      writeCredential(source.stateDir, { ...source.cred, credential: "different" });
    if (change === "same login") writeCredential(source.stateDir, source.cred);
    if (change === "machine" || change === "boot") {
      const prior = JSON.parse(readFileSync(file, "utf8"));
      writePrivate(
        file,
        JSON.stringify({ ...prior, [change === "boot" ? "bootId" : "machineId"]: randomUUID() }),
      );
    }
    return [row];
  });
  expect(await answer(wire(request))).toBeUndefined();
  expect(existsSync(path)).toBe(false);
  expect(vi.mocked(hostSessions)).toHaveBeenCalledOnce();
});

it("refuses a superseded ready and does not authorize on a missing marker", () => {
  const { first, open, link, id, marker } = enrolled();
  first.ready(id);
  const stale = open();
  open();
  expect(stale?.ready(id, link)).toBeUndefined();
  rmSync(marker);
  expect(open()?.ready(id, link)).toBeUndefined();
});

it("still enforces ordinary machine identity checks after another open", () => {
  const { first, open, id } = enrolled();
  first.ready(id);
  const stale = open();
  open();
  expect(() => stale?.ready(randomUUID())).toThrow("Mismatched enrollment");
});

it("checks stale linked identities without changing the active binding", () => {
  const { first, open, id, link, keys, source } = enrolled();
  first.ready(id);
  const stale = open();
  open();
  expect(() => stale?.ready(randomUUID(), link)).toThrow("Mismatched enrollment");
  expect(stale?.ready(undefined, link)).toBeUndefined();
  expect(keys.machineId()).toBe(id);
  writeCredential(source.stateDir, { ...source.cred, credential: "changed" });
  expect(() => stale?.ready(id, link)).toThrow("Enrollment changed");
});

it("reissues only the committed complete receipt on a fresh authenticated connection", async () => {
  const f = responder();
  const { request, respond, publicKey, pin, state, link, placement } = f;
  expect(await respond(wire(request))).toBeDefined();
  state.boot = nextBoot;
  const before = readFileSync(placement);
  const decisionId = randomUUID();
  state.at = request.scope.expiresAt + 10;
  const challenge = () => ({
    ...request,
    phase: "deliver" as const,
    observedBootId: nextBoot,
    issuedAt: state.at,
    deadline: state.at + 100,
    decisionId,
    attempt: randomUUID(),
    nonce: randomUUID(),
    connectionId: randomUUID(),
  });
  for (const c of [challenge(), challenge()]) {
    const next = f.bind({ ...link, connectionId: c.connectionId });
    if (!f.read().row.delivery) {
      expect(
        await next(wire({ ...c, phase: "finish", attempt: randomUUID(), nonce: randomUUID() })),
      ).toBeUndefined();
    }
    const raw = await next(wire(c));
    if (!raw) throw Error("Missing durable receipt");
    const receipt = decodeLocalRestartMachineFrame(raw, cap);
    if (receipt.type !== "restart.receipt") throw Error("Not a receipt");
    expect(receipt).toMatchObject({
      phase: "deliver",
      decisionId,
      status: "complete",
      treeIds: c.work.treeIds,
    });
    expect(
      verify(
        null,
        localRestartProofBytes(c, receipt, pin),
        publicKey,
        Buffer.from(receipt.proof, "hex"),
      ),
    ).toBe(true);
    expect(await next(wire(c))).toBeUndefined();
    expect(
      await next(wire({ ...challenge(), connectionId: c.connectionId, decisionId: randomUUID() })),
    ).toBeUndefined();
    expect(readFileSync(placement)).toEqual(before);
  }

  let saved: string | undefined;
  for (const lease of [challenge(), challenge()]) {
    const finish = { ...lease, phase: "finish" as const };
    const next = f.bind({ ...link, connectionId: finish.connectionId });
    const raw = await next(wire(finish));
    if (!raw) throw Error("Missing terminal receipt");
    const receipt = decodeLocalRestartMachineFrame(raw, cap);
    if (receipt.type !== "restart.receipt") throw Error("Not a receipt");
    expect(receipt).toMatchObject({
      phase: "finish",
      decisionId,
      status: "finished",
      treeIds: finish.work.treeIds,
    });
    expect(
      verify(
        null,
        localRestartProofBytes(finish, receipt, pin),
        publicKey,
        Buffer.from(receipt.proof, "hex"),
      ),
    ).toBe(true);
    expect(await next(wire(finish))).toBeUndefined();
    expect(JSON.parse(readFileSync(placement, "utf8"))).toMatchObject({
      restartDecision: decisionId,
      pending: [],
      stopping: [],
      stopped: [],
    });
    if (saved) expect(f.text()).toBe(saved);
    saved = f.text();
  }
});

it.each([true, false])(
  "fences exact cancellation with preparation already seen (%s)",
  async (prepared) => {
    const f = responder();
    const { request, respond } = f;
    const { scope, machineId, connectionId } = request;
    const cancel = { type: "restart.cancel", scope, machineId, connectionId } as const;
    if (prepared) expect(await respond(wire(request))).toBeDefined();
    const bytes = encodeLocalRestartKernelFrame(cancel, cap);
    expect(await respond(bytes)).toBeUndefined();
    expect(f.read().row.phase).toBe("cancelled");
    const after = f.text();
    expect(await respond(bytes)).toBeUndefined();
    expect(
      await respond(wire({ ...request, attempt: randomUUID(), nonce: randomUUID() })),
    ).toBeUndefined();
    expect(f.text()).toBe(after);
  },
);

it("ignores stale cancellation without changing the current preparation", async () => {
  const f = responder();
  const { request, respond, link, bind } = f;
  const { scope, machineId, connectionId } = request;
  const cancel = { type: "restart.cancel", scope, machineId, connectionId } as const;
  expect(await respond(wire(request))).toBeDefined();
  const before = f.text();
  for (const drift of [
    { machineId: randomUUID() },
    { connectionId: randomUUID() },
    { scope: { ...scope, ownerId: randomUUID() } },
    { scope: { ...scope, snapshotId: randomUUID() } },
    { scope: { ...scope, epoch: randomUUID() } },
  ]) {
    expect(
      await respond(encodeLocalRestartKernelFrame({ ...cancel, ...drift }, cap)),
    ).toBeUndefined();
    expect(f.text()).toBe(before);
  }
  const bytes = encodeLocalRestartKernelFrame(cancel, cap);
  for (const drift of [
    { negotiated: false },
    { current: () => false },
    { revision: link.revision + 1 },
  ]) {
    expect(await bind({ ...link, ...drift })(bytes)).toBeUndefined();
    expect(f.text()).toBe(before);
  }
  f.state.valid = false;
  expect(await respond(bytes)).toBeUndefined();
  expect(f.text()).toBe(before);
});

it("retains preparation if the socket closes while staging cancellation", async () => {
  const f = responder();
  expect(await f.respond(wire(f.request))).toBeDefined();
  const before = f.text();
  const { scope, machineId, connectionId } = f.request;
  const bytes = encodeLocalRestartKernelFrame(
    { type: "restart.cancel", scope, machineId, connectionId },
    cap,
  );
  setFsForTest({
    openSync(path, flags, mode) {
      if (String(path).startsWith(`${f.path}.`)) f.state.connected = false;
      return openSync(path, flags, mode);
    },
  });
  try {
    expect(await f.respond(bytes)).toBeUndefined();
    expect(f.state.connected).toBe(false);
    expect(f.text()).toBe(before);
  } finally {
    setFsForTest(undefined);
  }
});

it.each([false, true])(
  "serializes an exact cancellation during the scan and rechecks its socket (lost %s)",
  async (lost) => {
    const f = responder();
    const { scope, machineId, connectionId } = f.request;
    let pending: Promise<Uint8Array | undefined> | undefined;
    let connected = true;
    const cancel = f.bind({ ...f.link, current: () => connected });
    vi.mocked(hostSessions).mockImplementationOnce(async () => {
      pending = cancel(
        encodeLocalRestartKernelFrame(
          { type: "restart.cancel", scope, machineId, connectionId },
          cap,
        ),
      );
      connected = !lost;
      return [row];
    });
    const proof = await f.respond(wire(f.request));
    expect(proof !== undefined).toBe(lost);
    expect(pending).toBeDefined();
    expect(await pending).toBeUndefined();
    expect(f.read().row.phase).toBe(lost ? "captured" : "cancelled");
  },
);

it("replaces a disconnected queued cancellation with the exact fresh connection", async () => {
  const f = responder();
  const { scope, machineId } = f.request;
  const pending: Promise<Uint8Array | undefined>[] = [];
  const send = (current: () => boolean) => {
    const connectionId = randomUUID();
    const cancel = f.bind({ ...f.link, connectionId, current });
    pending.push(
      cancel(
        encodeLocalRestartKernelFrame(
          { type: "restart.cancel", scope, machineId, connectionId },
          cap,
        ),
      ),
    );
  };
  vi.mocked(hostSessions).mockImplementationOnce(async () => {
    let connected = true;
    send(() => connected);
    connected = false;
    send(() => true);
    return [row];
  });
  const response = await f.respond(wire(f.request));
  expect(await Promise.all(pending)).toEqual([undefined, undefined]);
  expect(f.read().row.phase).toBe("cancelled");
  expect(response).toBeUndefined();
});

it.each(["current", "lost", "deadline", "enrollment"] as const)(
  "orders predecessor cancellation before a back-to-back preparation (%s)",
  async (status) => {
    const f = responder();
    const { request, respond } = f;
    const { scope, machineId, connectionId } = request;
    expect(await respond(wire(request))).toBeDefined();
    const next = {
      ...request,
      scope: { ...scope, snapshotId: randomUUID(), sequence: scope.sequence + 1 },
      attempt: randomUUID(),
      nonce: randomUUID(),
    };
    const cancellation = respond(
      encodeLocalRestartKernelFrame(
        { type: "restart.cancel", scope, machineId, connectionId },
        cap,
      ),
    );
    const preparation = respond(wire(next));
    if (status === "lost") f.state.connected = false;
    if (status === "enrollment") f.state.valid = false;
    if (status === "deadline") f.state.tick += request.deadline - f.state.at;
    expect(await cancellation).toBeUndefined();
    const result = await preparation;
    if (status === "current") {
      expect(result).toBeDefined();
      expect(f.read().row).toMatchObject({ phase: "captured", scope: next.scope });
    } else {
      expect(result).toBeUndefined();
      expect(f.read().row.scope).toEqual(scope);
    }
  },
);

it("bounds a burst of cancellations and accepts the missed frame on retry", async () => {
  const { request, respond, read } = responder();
  const { scope, machineId, connectionId } = request;
  const frames = Array.from({ length: 18 }, (_, index) =>
    encodeLocalRestartKernelFrame(
      {
        type: "restart.cancel",
        scope: { ...scope, sequence: scope.sequence + index, snapshotId: randomUUID() },
        machineId,
        connectionId,
      },
      cap,
    ),
  );
  expect(await Promise.all(frames.map(respond))).toEqual(Array(18).fill(undefined));
  expect(read().row.scope.sequence).toBe(scope.sequence + 16);
  const last = frames.at(-1);
  if (!last) throw Error("Missing cancellation");
  expect(await respond(last)).toBeUndefined();
  expect(read().row.scope.sequence).toBe(scope.sequence + 17);
});

it("suppresses a pending preparation proof when its cancellation follows a burst", async () => {
  const { request, respond, read } = responder();
  const { machineId, connectionId } = request;
  const active = { ...request, scope: { ...request.scope, sequence: 17 } };
  const pending: Promise<Uint8Array | undefined>[] = [];
  vi.mocked(hostSessions).mockImplementationOnce(async () => {
    for (let sequence = 1; sequence <= active.scope.sequence; sequence++) {
      const scope =
        sequence === active.scope.sequence
          ? active.scope
          : { ...active.scope, sequence, snapshotId: randomUUID() };
      pending.push(
        respond(
          encodeLocalRestartKernelFrame(
            { type: "restart.cancel", scope, machineId, connectionId },
            cap,
          ),
        ),
      );
    }
    return [row];
  });
  const proof = await respond(wire(active));
  expect(await Promise.all(pending)).toEqual(Array(17).fill(undefined));
  expect(read().row).toMatchObject({ phase: "cancelled", scope: active.scope });
  expect(proof).toBeUndefined();
});

it("never signs a forged installation boot or a placement replaced since the hint", async () => {
  const { request, respond, link, placement, path } = responder();
  await vi.waitFor(() =>
    expect(link.sendHint).toHaveBeenCalledWith({
      placementId: request.work.placementId,
      bootId: oldBoot,
    }),
  );
  expect(await respond(wire({ ...request, bootId: randomUUID() }))).toBeUndefined();
  writePrivate(placement, readFileSync(placement, "utf8"));
  expect(
    await respond(wire({ ...request, attempt: randomUUID(), nonce: randomUUID() })),
  ).toBeUndefined();
  expect(existsSync(path)).toBe(false);
});
