import { once } from "node:events";
import { createServer } from "node:http";
import { Agent } from "node:https";
import { Socket } from "node:net";
import { connect } from "node:tls";
import { expect, it, vi } from "vitest";
import { resolveUpstreamTarget } from "../../../kernel/src/extensions/isolated/pg-upstream-target.js";
import { waitFor } from "../../src/kernel-helpers.js";
import { browser, gateway, host, REVOCATION_BOUND_MS, StorageTraffic } from "../storage-gateway.js";
import {
  collectEvidence,
  driveReplies,
  knownConfirmed,
  lostUpload,
  verifyOwners,
} from "./acceptance.js";
import { createOwned, roleMounts, slotMount } from "./containers.js";
import {
  commandFailure,
  diagnostic,
  holdReply,
  MultipartEvidence,
  refusal,
  roleFailure,
  safeReport,
} from "./diagnostics.ts";
import { finalATiming, type MarkStage, roleFailureEvidence } from "./failure.js";
import { MultipartGates } from "./gates.js";
import { checkTiming, RoleEvidence, readReport } from "./observations.ts";

const socket = new Socket();

it("counts a bucket DeleteObjects request even though no key appears in its URL", () => {
  const traffic = new StorageTraffic();
  traffic.request("POST", new URL("https://store.test/bucket/?delete=&x-id=DeleteObjects"));
  expect(traffic.unsupported).toBe(1);
});

it("requires a successful abort for each upload ID, even for the same key", () => {
  const traffic = new StorageTraffic();
  const url = "https://store.test/bucket/kernel/org/revoke/partial.bin";
  for (const id of ["first", "second+id"]) {
    traffic.response(
      "POST",
      new URL(`${url}?uploads`),
      200,
      `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      socket,
    );
  }
  const first = new URL(`${url}?uploadId=first`);
  const second = new URL(`${url}?uploadId=second%2Bid`);
  traffic.request("DELETE", first, socket);
  traffic.request("DELETE", second, socket);
  traffic.response("DELETE", second, 204);
  expect(traffic.complete()).toBe(false);
  traffic.response("DELETE", first, 204);
  expect(traffic.complete()).toBe(true);
});

const partial = "https://store.test/bucket/kernel/org/revoke/partial.bin";
function initiatedUpload() {
  const traffic = new StorageTraffic();
  traffic.response(
    "POST",
    new URL(`${partial}?uploads`),
    200,
    "<UploadId>first</UploadId>",
    socket,
  );
  return { traffic, target: new URL(`${partial}?uploadId=first`) };
}

it.each([
  ["duplicate", `${partial}?uploadId=first`],
  ["unknown ID", `${partial}?uploadId=other`],
  ["different key", `${partial}.other?uploadId=first`],
  ["missing ID", partial],
  ["ambiguous ID", `${partial}?uploadId=first&uploadId=other`],
])("rejects an extra DELETE even without a response (%s)", (_, url) => {
  const { traffic, target } = initiatedUpload();
  traffic.request("DELETE", target, socket);
  traffic.response("DELETE", target, 204);
  expect(traffic.complete()).toBe(true);
  traffic.request("DELETE", new URL(url), socket);
  expect(traffic.complete()).toBe(false);
  traffic.response("DELETE", new URL(url), 204);
  expect(traffic.complete()).toBe(false);
});

it.each([204, 403])("rejects a second response after HTTP %i", (status) => {
  const { traffic, target } = initiatedUpload();
  traffic.request("DELETE", target, socket);
  traffic.response("DELETE", target, status);
  traffic.response("DELETE", target, 204);
  expect(traffic.complete()).toBe(false);
});

it("rejects a successful response without a matching request", () => {
  const { traffic, target } = initiatedUpload();
  traffic.response("DELETE", target, 204);
  expect(traffic.complete()).toBe(false);
});

it("rejects an unrelated successful abort even if the counts match", () => {
  const { traffic, target } = initiatedUpload();
  traffic.request("DELETE", target, socket);
  traffic.response("DELETE", new URL(`${partial}?uploadId=other`), 204);
  expect(traffic.complete()).toBe(false);
});

it("rejects a repeated creation ID without resetting its abort history", () => {
  const { traffic, target } = initiatedUpload();
  traffic.request("DELETE", target, socket);
  traffic.response("DELETE", target, 204);
  traffic.response(
    "POST",
    new URL(`${partial}?uploads`),
    200,
    "<UploadId>first</UploadId>",
    socket,
  );
  expect(traffic.complete()).toBe(false);
});

it("rejects a retry after a rejected abort", () => {
  const { traffic, target } = initiatedUpload();
  traffic.request("DELETE", target, socket);
  traffic.response("DELETE", target, 403);
  traffic.request("DELETE", target, socket);
  traffic.response("DELETE", target, 204);
  expect(traffic.complete()).toBe(false);
});

it("rejects duplicate requests and missing requests even when totals match", () => {
  const { traffic, target } = initiatedUpload();
  traffic.response(
    "POST",
    new URL(`${partial}?uploads`),
    200,
    "<UploadId>second</UploadId>",
    socket,
  );
  traffic.request("DELETE", target, socket);
  traffic.request("DELETE", target, socket);
  traffic.response("DELETE", target, 204);
  traffic.response("DELETE", new URL(`${partial}?uploadId=second`), 204);
  expect(traffic.complete()).toBe(false);
});

it("removes only the named and labeled resource when creation times out", async () => {
  for (const kind of ["container", "volume", "image"] as const) {
    const calls: string[][] = [];
    const fake = async (...args: string[]) => {
      calls.push(args);
      if (calls.length === 1) throw new Error("timeout");
      return "other\nps6-owned";
    };
    const stack = new AsyncDisposableStack();
    await expect(
      createOwned(stack, fake, kind, "ps6-owned", "ps6=run", ["create"]),
    ).rejects.toThrow("timeout");
    await stack.disposeAsync();
    expect(calls[1]).toContain("label=ps6=run");
    expect(calls[2]?.at(-1)).toBe("ps6-owned");
    expect(calls[2]).not.toContain("other");
  }
});

it("keeps only a known diagnostic category", () => {
  expect(diagnostic("Error: Cannot find module /secret/token")).toBe("missing module");
  expect(diagnostic("unknown secret")).toBe("unknown failure");
});

it("mounts the SCRAM socket read-only on the role and only IPC on either supervisor", async () => {
  const socketDir = "/tmp/ps6-example/pg";
  const mounts = roleMounts("/tmp/ps6-example", socketDir);
  expect(mounts).toContain(`type=bind,src=${socketDir},dst=/var/run/postgresql,readonly`);
  for (const slot of ["control", "standard"]) {
    expect(slotMount(slot)).toEqual(["--mount", `type=volume,src=${slot},dst=/ipc,readonly`]);
  }
  const socket = "/var/run/postgresql/.s.PGSQL.5432";
  const url = "postgresql://127.0.0.1:32781/test";
  expect(await resolveUpstreamTarget({ url, socket, allowInsecureLoopback: false })).toEqual({
    kind: "socket",
    path: socket,
    port: 5432,
  });
});

it("reports only fixed stages and reasons, never a bootstrap path or rejected value", () => {
  const err = new Error(
    'invalid bootstrap manifest /private/key: marketplace: required when an entry has source "npm"',
  );
  expect(roleFailure(err, "startup")).toBe("bootstrap manifest: invalid manifest");
  const nested = new Error("Extension policy inventory is unavailable during startup", {
    cause: new Error("Unexpected storage archive /private/file"),
  });
  expect(roleFailure(nested, "startup")).toBe("bootstrap pin: archive mismatch");
  const socket = new Error("ENOENT: secret /private/socket");
  socket.stack =
    "Error: private\n    at checkDirectory (file:///private/secret/personal-store.js:180:7)";
  expect(roleFailure(socket, "startup")).toBe("storage slot: missing file or socket");
  expect(roleFailure(new Error("postgres://user:password@host/private"), "config")).toBe(
    "config: unknown failure",
  );
});

it("rejects untrusted diagnostic suffixes and keeps gate refusals separate from causes", () => {
  expect(safeReport("database: verification failed")).toBe("database: verification failed");
  expect(safeReport("database: verification failed private")).toBe("unknown failure");
  expect(commandFailure(new Error("invalid storage key: private"))).toBe("invalid storage key");
  const message = "Object storage readiness failed during backend";
  expect(refusal(`${message} private`)).toBe(message);
  const wrapper = new Error("another issue", { cause: new Error(message) });
  expect(refusal(wrapper.message)).toBeUndefined();
  expect(roleFailure(wrapper, "startup")).not.toContain(message);
});

it("distinguishes an absent DELETE from an unanswered, rejected or mismatched abort", () => {
  const traffic = new StorageTraffic();
  const key = "https://store.test/bucket/kernel/org/revoke/partial.bin";
  traffic.response("POST", new URL(`${key}?uploads`), 200, "<UploadId>private</UploadId>", socket);
  const target = new URL(`${key}?uploadId=private`);
  expect(traffic.multipart()).toEqual({
    initiated: 1,
    deletes: 0,
    responses: 0,
    wrongSocket: 0,
    responseFailures: 0,
    lastStatus: null,
    matched: 0,
    invalid: false,
  });
  traffic.request("DELETE", target, socket);
  expect(traffic.multipart()).toMatchObject({ deletes: 1, lastStatus: null });
  traffic.response("DELETE", target, 403);
  expect(traffic.multipart()).toMatchObject({ lastStatus: 403, matched: 0 });
  expect(traffic.complete()).toBe(false);
  const other = new URL(`${key}?uploadId=other`);
  traffic.request("DELETE", other, socket);
  traffic.response("DELETE", other, 204);
  expect(traffic.multipart()).toEqual({
    initiated: 1,
    deletes: 2,
    responses: 2,
    wrongSocket: 0,
    responseFailures: 1,
    lastStatus: 204,
    matched: 0,
    invalid: true,
  });
  expect(traffic.complete()).toBe(false);
});

it("keeps begin outcomes at revocation separate from later outcomes and cleanup warnings", () => {
  const evidence = new MultipartEvidence();
  evidence.step({ action: "uploadPart", ok: true });
  const before = evidence.snapshot();
  evidence.step({ action: "beginMultipart", ok: true });
  evidence.step({ action: "beginMultipart", ok: false });
  const msg = "Object storage multipart cleanup failed";
  evidence.log({ level: "warn", msg: "Object storage request failed", plugin: "object-store-s3" });
  evidence.log({ level: "warn", msg, plugin: "other" });
  evidence.log({ level: "info", msg, plugin: "object-store-s3" });
  evidence.log({
    level: "warn",
    msg: "Object storage multipart cleanup failed",
    plugin: "object-store-s3",
    key: "private",
  });
  expect(before).toEqual({ begun: 0, beginFailed: 0, cleanupFailed: 0 });
  expect(evidence.snapshot()).toEqual({ begun: 1, beginFailed: 1, cleanupFailed: 1 });
});

it("refuses a matching abort on any socket except the Create socket", () => {
  const { traffic, target } = initiatedUpload();
  traffic.request("DELETE", target, new Socket());
  traffic.response("DELETE", target, 204);
  expect(traffic.multipart()).toMatchObject({ wrongSocket: 1, invalid: true });
  expect(traffic.complete()).toBe(false);
});

async function tlsStore(cleanup: AsyncDisposableStack, keepAliveMs?: number) {
  const upstream = createServer((req, res) => {
    res.setHeader("Connection", "close");
    res.setHeader("Keep-Alive", "timeout=2");
    if (req.method === "POST") res.end("<UploadId>synthetic</UploadId>");
    else res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanup.defer(() => {
    upstream.close();
    upstream.closeAllConnections();
  });
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("No test listener");
  const gw = await gateway({ endpoint: `http://127.0.0.1:${address.port}` }, false, keepAliveMs);
  cleanup.defer(() => gw.close());
  return gw;
}

it("exposes a shorter test peer lifetime to the actual TLS client", async () => {
  await using cleanup = new AsyncDisposableStack();
  const gw = await tlsStore(cleanup, 2000);
  const agent = new Agent({ keepAlive: true });
  cleanup.defer(() => agent.destroy());
  const result = await browser(gw, `https://${host}/bucket/kernel/org/revoke/partial.bin?uploads`, {
    agent,
    method: "POST",
  });
  expect(result.headers["keep-alive"]).toBe("timeout=2");
});

it("holds the ID and abort replies independently on persistent downstream TLS", async () => {
  await using cleanup = new AsyncDisposableStack();
  const gw = await tlsStore(cleanup);
  const known = "/bucket/kernel/org/revoke/partial.bin";
  const pending = "/bucket/kernel/org/revoke/pending.bin";
  gw.gates.arm(known, pending);
  const send = (path: string) => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    cleanup.defer(() => agent.destroy());
    return (method: string) =>
      browser(
        gw,
        `https://${host}${path}?${method === "POST" ? "uploads" : "uploadId=synthetic"}`,
        { method, agent },
      );
  };
  const first = send(known),
    second = send(pending);
  const create = await first("POST");
  expect(create.httpVersion).toBe("1.1");
  expect(create.headers.connection).toBe("keep-alive");
  expect(create.headers["keep-alive"]).toBe("timeout=70");
  let delivered = false,
    acknowledged = 0;
  const id = second("POST").then(() => {
    delivered = true;
  });
  await waitFor(async () => gw.gates.pendingHeld, 1000);
  gw.gates.watchConnections();
  let knownReceived = false;
  const abort = first("DELETE").then(() => {
    knownReceived = true;
    acknowledged++;
  });
  await waitFor(async () => gw.gates.heldReplies === 1, 1000);
  expect(delivered).toBe(false);
  // The downstream clients only act on bytes actually received. Drive the
  // same release sequence as Linux, including the known-only terminal check.
  const other = id.then(() => second("DELETE")).then(() => acknowledged++);
  // Force the legal ordering where both clients consume their replies before
  // the server records the pending finish. Only forward real finish events.
  const clients = Promise.all([abort, other]);
  const record = gw.gates.forwarded.bind(gw.gates);
  vi.spyOn(gw.gates, "forwarded").mockImplementation((url) => {
    if (url.pathname !== pending) return record(url);
    void clients.then(
      () => setImmediate(() => record(url)),
      () => {},
    );
  });
  const { role, emit } = trace();
  let confirmed = false;
  const until = performance.now() + REVOCATION_BOUND_MS;
  await driveReplies(
    gw,
    async () => {
      // The pending ID stays with the gateway until the known owner has confirmed.
      expect(delivered).toBe(confirmed);
      expect(gw.gates.waiting("pending")).toBe(confirmed);
      if (gw.gates.waiting("known")) expect(acknowledged).toBe(0);
      if (knownReceived && !confirmed) {
        expect(acknowledged).toBe(1);
        confirmed = true;
        emit(7, "terminal", 150, terminal);
      }
      return role.report();
    },
    () => {},
  );
  expect(confirmed).toBe(true);
  expect(gw.traffic.complete()).toBe(true);
  expect(gw.gates.newConnections).toBe(0);
  await clients;
  expect(acknowledged).toBe(2);
  // Client end and server finish are independent. Share the gate budget.
  const labels = ["known", "pending"] as const;
  await waitFor(
    async () => labels.every((label) => gw.gates.observed(label).forwarded === 1),
    until - performance.now(),
    "both downstream finishes",
  );
  expect(performance.now()).toBeLessThanOrEqual(until);
  for (const label of labels)
    expect(gw.gates.observed(label)).toEqual({
      deletes: 1,
      matched: true,
      sameSocket: true,
      responses: 1,
      status: 204,
      forwarded: 1,
    });
});

it("does not let a pre-window TLS handshake hide a failed reconnect", async () => {
  await using cleanup = new AsyncDisposableStack();
  const gw = await tlsStore(cleanup);
  gw.gates.arm("/known", "/pending");
  const accepts = vi.spyOn(gw.gates, "accept");
  async function open(count: number) {
    const raw = new Socket();
    cleanup.defer(() => {
      raw.destroy();
    });
    raw.connect(gw.port, "127.0.0.1");
    await once(raw, "connect");
    await waitFor(async () => accepts.mock.calls.length === count, 1000);
    return raw;
  }
  const earlier = await open(1);
  gw.gates.watchConnections();
  const failed = await open(2);
  failed.destroy();
  const tls = connect({ socket: earlier, servername: host, ca: gw.ca });
  cleanup.defer(() => {
    tls.destroy();
  });
  await once(tls, "secureConnect");
  tls.write(`GET /probe HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  await once(tls, "data");
  expect(gw.gates.newConnections).toBe(1);
  const probe = new Agent({ keepAlive: false });
  cleanup.defer(() => probe.destroy());
  await browser(gw, `https://${host}/probe`, { method: "GET", agent: probe });
  expect(accepts).toHaveBeenCalledTimes(3);
  expect(gw.gates.newConnections).toBe(1);
});

const response = { http11: true, keepAliveSeconds: 70 };
const terminal = {
  releaseConfirmed: true,
  createDispatched: true,
  createStep: "registered",
  registrations: 1,
  registerMs: 12,
  httpStatus: 204,
  reason: "abort_acknowledged",
  idBound: true,
  claimed: true,
  handedOff: true,
  acknowledged: true,
  connectAttempts: 1,
  cancelledAtMs: 110,
};
function trace() {
  const role = new RoleEvidence();
  const emit = (uploadSeq: number, phase: string, atMs: number, extra = {}) =>
    role.step({ action: "multipartCleanup", uploadSeq, phase, atMs, ...extra });
  role.start("known");
  emit(7, "reserved", 1);
  emit(7, "connect", 2);
  emit(7, "response", 3, response);
  role.step({ action: "beginMultipart", ok: true, uploadSeq: 7 });
  role.start("pending");
  emit(9, "reserved", 4);
  emit(9, "connect", 5);
  role.revoke(100);
  emit(7, "cancel", 110);
  emit(9, "cancel", 112);
  role.observe("known", "reject", 125);
  role.observe("known", "cancel", 126);
  role.observe("pending", "cancel", 127);
  role.observe("pending", "reject", 128);
  return { role, emit };
}

it("keeps concurrent uploads, host cancellation and caller rejection on one role clock", () => {
  const { role, emit } = trace();
  emit(9, "response", 130, response);
  emit(9, "terminal", 140, { ...terminal, cancelledAtMs: 112, secret: "private" });
  role.step({ action: "beginMultipart", ok: false, uploadSeq: 9 });
  emit(7, "terminal", 5110, terminal);
  const raw = role.report();
  expect(JSON.stringify(raw)).not.toContain("private");
  const report = readReport(JSON.parse(JSON.stringify(raw)));
  expect(report.atRevokeRequest).toMatchObject({ begun: 1, beginFailed: 0 });
  expect(report.current).toMatchObject({ begun: 1, beginFailed: 1 });
  expect(report.uploads.known).toMatchObject({
    begun: 1,
    connects: 1,
    rejectionMs: 25,
    cleanupMs: 5000,
  });
  expect(report.uploads.pending).toMatchObject({
    begun: 0,
    connects: 1,
    rejectionMs: 28,
    cleanupMs: 28,
  });
  expect(checkTiming(report, "known")).toBe(true);
  expect(checkTiming(report, "pending")).toBe(true);
});

it.each(["late", "missing", "extra", "reset", "duplicate", "short", "closed", "malformed"])(
  "rejects %s cleanup evidence",
  (kind) => {
    const { role, emit } = trace();
    if (kind === "extra") emit(7, "connect", 119);
    if (kind === "duplicate") emit(7, "cancel", 120);
    if (kind !== "missing")
      emit(7, "terminal", kind === "late" ? 5111 : 140, {
        ...terminal,
        cancelledAtMs: kind === "reset" ? 112 : 110,
      });
    const report = role.report();
    const known = report.uploads.known;
    if (!known) throw new Error("Missing upload");
    if (kind === "short") known.keepAliveSeconds = 69;
    if (kind === "closed") known.http11 = false;
    if (kind === "malformed") known.keepAliveSeconds = null;
    expect(report.invalid || !checkTiming(report, "known")).toBe(true);
  },
);

it("does not echo unexpected fields in a role response", () => {
  const { role } = trace();
  expect(() => readReport({ ...role.report(), key: "private" })).toThrow(
    /^Malformed multipart evidence$/,
  );
});

function owners() {
  const { role, emit } = trace();
  emit(9, "response", 130, response);
  emit(9, "terminal", 140, { ...terminal, cancelledAtMs: 112, elapsedMs: 28 });
  role.step({ action: "beginMultipart", ok: false, uploadSeq: 9 });
  emit(7, "terminal", 150, terminal);
  const a = role.report();
  const b = readReport({
    invalid: false,
    current: { begun: 2, beginFailed: 0, cleanupFailed: 1 },
    atRevokeRequest: { begun: 2, beginFailed: 0, cleanupFailed: 0 },
    markedAt: 100,
    uploads: {
      healthy: { begun: 1, beginFailed: 0, connects: 1, ...response },
      lost: {
        ...a.uploads.known,
        terminal: {
          ...terminal,
          reason: "connection_lost",
          httpStatus: 0,
          claimed: false,
          handedOff: false,
          acknowledged: false,
        },
      },
    },
  });
  return { a, b };
}

it("requires separate terminal proofs for both confirmations and the lost connection", () => {
  const { a, b } = owners();
  verifyOwners(a, b);
  for (const label of ["known", "pending", "lost"] as const) {
    const other = owners();
    const item = label === "lost" ? other.b.uploads.lost : other.a.uploads[label];
    if (!item?.terminal) throw new Error("Missing terminal proof");
    item.terminal.acknowledged = !item.terminal.acknowledged;
    expect(() => verifyOwners(other.a, other.b)).toThrow();
  }
  b.current.cleanupFailed = 2;
  expect(() => verifyOwners(a, b)).toThrow();
});

it.each(["known", "pending", "lost"] as const)("requires a confirmed release for %s", (label) => {
  const { a, b } = owners();
  const item = (label === "lost" ? b : a).uploads[label];
  if (!item?.terminal) throw new Error("Missing terminal proof");
  item.terminal.releaseConfirmed = false;
  expect(() => verifyOwners(a, b)).toThrow();
});

it.each([undefined, null, 1, "true"])(
  "rejects missing or mistyped release evidence (%j)",
  (value) => {
    const { role, emit } = trace();
    const event = { ...terminal, releaseConfirmed: value };
    emit(7, "terminal", 150, event);
    const snapshot = role.report();
    expect(snapshot.invalid).toBe(true);
    expect(snapshot.uploads.known?.terminal).toBeUndefined();
    expect(() => knownConfirmed(snapshot)).toThrow();
  },
);

it.each([
  ["completion_unconfirmed", true],
  ["release_unconfirmed", false],
  // Completion uncertainty takes precedence when both outcomes are unknown.
  ["completion_unconfirmed", false],
] as const)(
  "retains the DELETE acknowledgement but refuses %s with releaseConfirmed=%s",
  (reason, releaseConfirmed) => {
    const { role, emit } = trace();
    const event = { ...terminal, reason, releaseConfirmed };
    emit(7, "terminal", 150, event);
    const snapshot = readReport(JSON.parse(JSON.stringify(role.report())));
    expect(snapshot.invalid).toBe(false);
    expect(snapshot.uploads.known?.terminal).toEqual(event);
    expect(() => knownConfirmed(snapshot)).toThrow();
  },
);

it("never selects an unrelated residual upload for operator cleanup", async () => {
  const gates = new MultipartGates();
  gates.arm("/known", "/pending");
  const key = "org/controls/lost.bin";
  await gates.created(new URL(`https://store.test/bucket/${key}`), new Socket(), "expected");
  const match = { Key: key, UploadId: "expected" };
  expect(lostUpload(gates, "bucket", key, [match])).toBe("expected");
  expect(lostUpload(gates, "bucket", key, [{ ...match, UploadId: "other" }])).toBeUndefined();
  expect(lostUpload(gates, "bucket", key, [{ ...match, Key: `${key}-other` }])).toBeUndefined();
  expect(lostUpload(gates, "bucket", key, [{ ...match, UploadId: "other" }, match])).toBe(
    "expected",
  );
});

it("rejects late cancellation clocks and out-of-order Create events", () => {
  const { a, b } = owners();
  const known = a.uploads.known,
    pending = a.uploads.pending,
    lost = b.uploads.lost;
  if (!known?.terminal || !pending || !lost) throw new Error("Missing evidence");
  a.invalid = true;
  expect(checkTiming(a, "known")).toBe(false);
  a.invalid = false;
  Object.assign(known, {
    inputCancelledAt: 110,
    rejectedAt: 115,
    rejectionMs: 15,
    cancelAt: 200,
    terminalAt: 5200,
    cleanupMs: 5000,
  });
  known.terminal.cancelledAtMs = 200;
  expect(checkTiming(a, "known")).toBe(false);
  for (const responseAt of [104, 127, 128, 141]) {
    pending.responseAt = responseAt;
    expect(checkTiming(a, "pending")).toBe(false);
  }
  lost.responseAt = 105;
  expect(checkTiming(b, "lost")).toBe(false);
  const fresh = owners().a;
  if (!fresh.uploads.known) throw new Error("Missing known ID evidence");
  fresh.uploads.known.responseAt = 105;
  expect(checkTiming(fresh, "known")).toBe(false);
});

it.each([
  { createDispatched: undefined },
  { createDispatched: 0 },
  { createDispatched: false },
  { httpStatus: undefined },
  { httpStatus: 99 },
  { httpStatus: 600 },
  { httpStatus: 204.1 },
  { httpStatus: 200 },
])("refuses an unproven dispatch or abort service response %j", (fields) => {
  const { role, emit } = trace();
  emit(7, "terminal", 140, { ...terminal, ...fields });
  expect(checkTiming(role.report(), "known")).toBe(false);
});

it("never forwards hold errors, echoed suffixes or object metadata", () => {
  for (const error of ["private", "Isolated RPC handler failed: private"]) {
    expect(holdReply({ state: "failed", error })).toEqual({
      state: "failed",
      error: "unknown failure",
    });
  }
  const completed = { state: "completed", value: "private" };
  expect(holdReply(completed)).toEqual({ state: "completed" });
  expect(holdReply({ state: "failed", error: "Isolated RPC call refused" })).toEqual({
    state: "failed",
    error: "Isolated RPC call refused",
  });
});

it.each([0, 2])("rejects %i pending begin failures", (count) => {
  const { a, b } = owners();
  if (!a.uploads.pending) throw new Error("Missing pending evidence");
  a.current.beginFailed = a.uploads.pending.beginFailed = count;
  expect(() => verifyOwners(a, b)).toThrow();
});

it("reports how far a Create that was never sent got", () => {
  const { role, emit } = trace();
  emit(7, "terminal", 115, {
    ...terminal,
    reason: "not_sent",
    createDispatched: false,
    createStep: "expired",
    registrations: 3,
    registerMs: 150,
  });
  expect(roleFailureEvidence("A", role.report())).toMatchObject({
    known: {
      terminal: { reason: "not_sent", createStep: "expired", registrations: 3, registerMs: 150 },
    },
  });
});

it("refuses a pending terminal while only the known reply is released", () => {
  const { a } = owners();
  expect(() => knownConfirmed(a)).toThrow();
  const { role, emit } = trace();
  emit(9, "response", 130, response);
  emit(9, "terminal", 140, { ...terminal, cancelledAtMs: 112 });
  expect(() => knownConfirmed(role.report())).toThrow();
  const known = trace();
  expect(knownConfirmed(known.role.report())).toBe(false);
  known.emit(7, "terminal", 150, terminal);
  expect(knownConfirmed(known.role.report())).toBe(true);
});

function observation() {
  const { a, b } = owners();
  const traffic = new StorageTraffic();
  for (const id of ["first", "second"]) {
    const url = new URL(`${partial}?uploadId=${id}`);
    traffic.response(
      "POST",
      new URL(`${partial}?uploads`),
      200,
      `<UploadId>${id}</UploadId>`,
      socket,
    );
    traffic.request("DELETE", url, socket);
    traffic.response("DELETE", url, 204);
  }
  const empty = { objects: 0, active: 0, matched: false };
  return {
    gw: { traffic, gates: new MultipartGates(), counts: { held: 1, released: 1 } },
    prepare: vi.fn(async () => {}),
    gate: vi.fn(async (_stage: MarkStage) => {}),
    unavailable: vi.fn(async () => {}),
    idle: vi.fn(async () => {}),
    read: vi.fn(async (replica: "A" | "B") => (replica === "A" ? a : b)),
    inspect: vi.fn(async () => ({
      known: empty,
      pending: empty,
      lost: { objects: 0, active: 1, matched: true },
    })),
    dispose: vi.fn(async () => {}),
  };
}

it("collects independent failures and always attempts disposal without echoing exceptions", async () => {
  const steps = observation();
  const fail = new Error("private path and storage details");
  steps.gate.mockRejectedValue(fail);
  steps.unavailable.mockRejectedValue(fail);
  steps.idle.mockRejectedValue(fail);
  steps.inspect.mockRejectedValue(fail);
  steps.dispose.mockRejectedValue(fail);
  const { b } = owners();
  b.current.cleanupFailed = 0;
  steps.read.mockImplementation(async (replica) => {
    if (replica === "A") throw fail;
    return b;
  });
  const failure = await collectEvidence(steps).then(
    () => "",
    (e) => e.message,
  );
  for (const label of [
    "gate",
    "unavailable A",
    "idle B",
    "read A",
    "terminal B",
    "operator inspection",
    "operator dispose",
  ])
    expect(failure).toContain(label);
  expect(failure).not.toContain("private");
  expect(steps.dispose).toHaveBeenCalledTimes(1);
  expect(steps.idle).toHaveBeenCalledTimes(2);
});

it("emits only whitelisted counts and elapsed times on success", async () => {
  const summary = await collectEvidence(observation());
  expect(summary).toEqual({
    A: { known: { rejectionMs: 25, cleanupMs: 40 }, pending: { rejectionMs: 28, cleanupMs: 28 } },
    B: { markIsConservativeUpperBound: true, lost: { rejectionMs: 25, cleanupMs: 40 } },
    wire: {
      initiated: 2,
      deletes: 2,
      responses: 2,
      matched: 2,
      responseFailures: 0,
      wrongSocket: 0,
      newConnections: 0,
      lostDeletes: 0,
      released: 1,
    },
    residual: { known: 0, pending: 0, lost: 1, objects: 0 },
  });
});

it("inspects before disposing even after a preparation failure", async () => {
  const steps = observation();
  steps.prepare.mockRejectedValue(new Error("secret"));
  steps.dispose.mockRejectedValue(new Error("sensitive"));
  await expect(collectEvidence(steps)).rejects.toThrow(
    /^Multipart acceptance failed \(operator dispose, preparation\)\n/,
  );
  expect(steps.gate).not.toHaveBeenCalled();
  expect(steps.read).toHaveBeenCalledTimes(2);
  expect(steps.inspect).toHaveBeenCalledBefore(steps.dispose);
});

it("preserves concurrent wire, owner and residue failures when disposal also fails", async () => {
  const steps = observation();
  steps.gw.gates.invalid = true;
  const { a, b } = owners();
  a.current.beginFailed = 0;
  steps.read.mockImplementation(async (role) => (role === "A" ? a : b));
  const inspect = steps.inspect.getMockImplementation();
  if (!inspect) throw new Error("Missing inspection");
  const state = await inspect();
  state.known.active = 1;
  steps.inspect.mockResolvedValue(state);
  steps.dispose.mockRejectedValue(new Error("private"));
  await expect(collectEvidence(steps)).rejects.toThrow(
    /^Multipart acceptance failed \(operator dispose, residue, terminal A, wire\)\n/,
  );
});

it("preserves the failed gate before release and reports a missing pending DELETE", async () => {
  const steps = observation();
  const { a, b } = owners();
  const pending = a.uploads.pending;
  if (!pending?.terminal) throw new Error("Missing terminal");
  Object.assign(pending.terminal, {
    reason: "route_refused",
    httpStatus: 0,
    claimed: false,
    handedOff: false,
    acknowledged: false,
  });
  const { traffic, gates } = steps.gw;
  gates.arm("/revoke/partial.bin", "/revoke/pending.bin");
  const target = new URL("https://private.test/revoke/partial.bin?uploadId=private");
  await gates.created(target, socket, "private");
  gates.request(socket, "DELETE", target);
  const one = gates.holdReply(target, 204);
  vi.spyOn(traffic, "complete").mockReturnValue(false);
  vi.spyOn(traffic, "multipart").mockReturnValue({
    ...traffic.multipart(),
    deletes: 1,
    responses: 1,
    matched: 1,
  });
  steps.read.mockImplementation(async (role) => (role === "A" ? a : b));
  const inspect = await steps.inspect();
  inspect.pending.active = 1;
  steps.inspect.mockResolvedValue(inspect);
  steps.gate.mockImplementation(async (stage) => {
    gates.pendingHeld = true;
    await driveReplies(
      steps.gw,
      async () => {
        const snapshot = structuredClone(a);
        delete snapshot.uploads.pending?.terminal;
        if (gates.waiting("known")) delete snapshot.uploads.known?.terminal;
        return snapshot;
      },
      stage,
    );
  });
  vi.useFakeTimers();
  const outcome = collectEvidence(steps).then(
    () => "",
    (e) => e.message,
  );
  try {
    await vi.advanceTimersByTimeAsync(15100);
  } finally {
    vi.useRealTimers();
  }
  const failure = await outcome;
  await one;
  expect(failure).not.toContain("private");
  expect(failure).toContain("abort replies, gate, residue, terminal A, wire");
  const report = JSON.parse(failure.split("\n")[1]);
  expect(report.gate).toMatchObject({
    stage: "wait for pending DELETE reply",
    knownHeld: false,
    pendingHeld: false,
  });
  expect(report.gate.known).toEqual({
    deletes: 1,
    matched: true,
    sameSocket: true,
    responses: 1,
    status: 204,
    forwarded: 0,
  });
  expect(report.gate.pending).toEqual({ deletes: 0, responses: 0, forwarded: 0 });
  expect(report.final.A.pending).toMatchObject({
    inputCancelled: true,
    rejectionMs: 28,
    cleanupMs: 28,
    cancelled: true,
    terminal: { elapsedMs: 28, reason: "route_refused", httpStatus: 0, claimed: false },
  });
  expect(report.final.B.lost.terminal.reason).toBe("connection_lost");
  expect(report.final.wire).toMatchObject({ deletes: 1, matched: 1 });
  expect(report.final.residue.pending.active).toBe(1);
});

it("never serializes unexpected labels, values or exceptions in a failure snapshot", async () => {
  const steps = observation();
  const { a, b } = owners();
  const poison = "https://private.test/key?uploadId=secret";
  Object.assign(a.uploads.known ?? {}, {
    begun: 99999999,
    cleanupMs: -1,
    rejectionMs: Infinity,
    http11: poison,
    uploadSeq: 88888888,
  });
  Object.assign(a.uploads.known?.terminal ?? {}, {
    reason: poison,
    httpStatus: 999,
    claimed: poison,
    elapsedMs: poison,
    secret: poison,
  });
  Object.assign(a.uploads, { [poison]: poison });
  const wire = steps.gw.gates.observed("known");
  Object.assign(wire, {
    status: 700,
    matched: poison,
    deletes: -1,
    sameSocket: poison,
    extra: poison,
  });
  const residue = await steps.inspect();
  Object.assign(residue.known, { active: 99999999, matched: poison, extra: poison });
  steps.inspect.mockResolvedValue(residue);
  steps.read.mockImplementation(async (role) => (role === "A" ? a : b));
  steps.gate.mockRejectedValue(new Error(poison));
  const failure = await collectEvidence(steps).then(
    () => "",
    (e) => e.message,
  );
  expect(failure).not.toMatch(/private|secret|uploadSeq|:(99999999|88888888)\b|Infinity/);
  const report = JSON.parse(failure.split("\n")[1]);
  expect(report.final.wire.known).toEqual({ responses: 0, forwarded: 0 });
  expect(report.final.residue.known).toEqual({ objects: 0 });
  expect(report.final.A.known.terminal).toMatchObject({ acknowledged: true });
  for (const field of ["reason", "httpStatus", "claimed", "elapsedMs"])
    expect(report.final.A.known.terminal).not.toHaveProperty(field);
  for (const field of ["begun", "cleanupMs", "rejectionMs", "http11"])
    expect(report.final.A.known).not.toHaveProperty(field);
});

it("distinguishes a claimed but unsent abort from a confirmed pending abort", async () => {
  const steps = observation();
  const { a, b } = owners();
  const { role, emit } = trace();
  const before = role.report();
  emit(7, "terminal", 150, {
    ...terminal,
    reason: "connection_lost",
    httpStatus: 0,
    claimed: true,
    handedOff: false,
    acknowledged: false,
    elapsedMs: 40,
  });
  const known = role.report().uploads.known;
  if (!known) throw new Error("Missing known upload");
  a.uploads.known = known;
  steps.read.mockImplementation(async (r) => (r === "A" ? a : b));
  steps.gate.mockImplementation(async (stage) => {
    stage("check pending Create", before);
    stage("wait for known DELETE reply");
    throw new Error("private");
  });
  const failure = await collectEvidence(steps).then(
    () => "",
    (e) => e.message,
  );
  const report = JSON.parse(failure.split("\n")[1]);
  expect(report.beforeRelease.create.A.known).not.toHaveProperty("terminal");
  expect(report.final.A.known.terminal).toMatchObject({
    reason: "connection_lost",
    httpStatus: 0,
    claimed: true,
    handedOff: false,
    acknowledged: false,
    elapsedMs: 40,
  });
  expect(report.final.A.pending.terminal).toMatchObject({ httpStatus: 204, acknowledged: true });
});

function timedOwners() {
  const { a } = owners();
  const known = a.uploads.known;
  const pending = a.uploads.pending;
  if (!known?.terminal || !pending?.terminal) throw new Error("Incomplete fixture");
  known.terminal.elapsedMs = 40;
  return { a, known, pending };
}

it("splits the final A clock at the Create response without mixing duration origins", async () => {
  const steps = observation();
  const { a, pending } = timedOwners();
  Object.assign(pending.terminal ?? {}, {
    reason: "route_refused",
    httpStatus: 0,
    acknowledged: false,
    claimed: false,
    handedOff: false,
    secret: "private",
  });
  const { b } = owners();
  steps.read.mockImplementation(async (role) => (role === "A" ? a : b));
  const failure = await collectEvidence(steps).then(
    () => "",
    (e) => e.message,
  );
  expect(failure).toContain("terminal A");
  expect(failure).not.toMatch(/private|secret|markedAt|uploadSeq|cancelledAtMs/);
  const { final } = JSON.parse(failure.split("\n")[1]);
  expect(final.A.pending.responseMs - final.A.pending.cancelMs).toBe(114);
  expect(final.timingA).toEqual({
    known: {
      reserveToMarkMs: 99,
      reserveToResponseMs: 2,
      markToCancelMs: 10,
      markToTerminalMs: 50,
      cancelToTerminalMs: 40,
      responseToCancelMs: 107,
      responseToTerminalMs: 147,
    },
    pending: {
      reserveToMarkMs: 96,
      reserveToResponseMs: 126,
      markToCancelMs: 12,
      markToTerminalMs: 40,
      cancelToTerminalMs: 28,
      cancelToResponseMs: 18,
      responseToTerminalMs: 10,
    },
    pendingMinusKnownCancelMs: 2,
    pendingMinusKnownTerminalMs: -10,
  });
});

it.each(["prepare", "last read"])("does not reuse a snapshot after failed %s", async (stage) => {
  const steps = observation();
  const { a } = timedOwners();
  const { b } = owners();
  let reads = 0;
  if (stage === "prepare") steps.prepare.mockRejectedValue(new Error("private"));
  steps.read.mockImplementation(async (role) => {
    if (role === "B") return b;
    if (++reads === 2) throw new Error("private");
    return a;
  });
  const failure = await collectEvidence(steps).then(
    () => "",
    (e) => e.message,
  );
  expect(reads).toBe(stage === "prepare" ? 1 : 2);
  expect(failure).toContain(stage === "prepare" ? "preparation" : "read A");
  expect(failure).not.toContain("private");
  const { final } = JSON.parse(failure.split("\n")[1]);
  expect(final.A.pending.cleanupMs).toBe(28);
  expect(final.timingA).toBe("unknown");
  expect(steps.dispose).toHaveBeenCalledTimes(1);
});

it("rounds signed differences only after subtracting the two role stamps", () => {
  const { a, known, pending } = timedOwners();
  known.terminalAt = 150.006;
  pending.terminalAt = 140.004;
  known.cleanupMs = known.terminalAt - 110;
  pending.cleanupMs = pending.terminalAt - 112;
  Object.assign(known.terminal ?? {}, { elapsedMs: known.cleanupMs });
  Object.assign(pending.terminal ?? {}, { elapsedMs: pending.cleanupMs });
  expect(finalATiming(a)).toMatchObject({ pendingMinusKnownTerminalMs: -10 });
});

it("keeps missing or contradictory clock edges out of dependent durations", () => {
  const { a, known, pending } = timedOwners();
  for (const responseAt of [undefined, 127, 128, 140, 141, Infinity, "130"]) {
    Object.assign(pending, { responseAt });
    expect(finalATiming(a)).toMatchObject({
      pending: { cancelToResponseMs: "unknown", responseToTerminalMs: "unknown" },
      pendingMinusKnownTerminalMs: -10,
    });
  }
  pending.responseAt = 130;
  known.responseAt = 100;
  expect(finalATiming(a)).toMatchObject({ known: { responseToCancelMs: "unknown" } });
  delete pending.reservedAt;
  expect(finalATiming(a)).toMatchObject({ pending: { cancelToResponseMs: "unknown" } });
  pending.reservedAt = 4;
  pending.cleanupMs = 29;
  expect(finalATiming(a)).toMatchObject({
    pending: { markToTerminalMs: "unknown", responseToTerminalMs: "unknown" },
    pendingMinusKnownTerminalMs: "unknown",
  });
  pending.cleanupMs = 28;
  Object.assign(pending.terminal ?? {}, { elapsedMs: 29 });
  expect(finalATiming(a)).toMatchObject({ pendingMinusKnownTerminalMs: "unknown" });
  Object.assign(pending.terminal ?? {}, { elapsedMs: 28 });
  for (const change of [{ rejectionMs: 27 }, { inputCancelledAt: 111 }, { rejectedAt: 111 }]) {
    const copy = timedOwners();
    Object.assign(copy.pending, change);
    expect(finalATiming(copy.a)).toMatchObject({
      pending: "unknown",
      pendingMinusKnownCancelMs: "unknown",
    });
  }
  Object.assign(pending.terminal ?? {}, { cancelledAtMs: 113 });
  expect(finalATiming(a)).toMatchObject({ pending: "unknown" });
  expect(finalATiming({ ...a, invalid: true })).toBe("unknown");
});

it("keeps the original failure when final timing cannot be projected", async () => {
  const steps = observation();
  const { a, pending } = timedOwners();
  const { b } = owners();
  steps.read.mockImplementation(async (role) => (role === "A" ? a : b));
  steps.dispose.mockImplementation(async () => {
    Object.defineProperty(pending.terminal ?? {}, "cancelledAtMs", {
      get() {
        throw new Error("private");
      },
    });
    throw new Error("private");
  });
  const failure = await collectEvidence(steps).then(
    () => "",
    (e) => e.message,
  );
  expect(failure).toMatch(/^Multipart acceptance failed \(operator dispose\)\n/);
  expect(failure).not.toContain("private");
  expect(JSON.parse(failure.split("\n")[1]).final.timingA).toBe("unknown");
});
