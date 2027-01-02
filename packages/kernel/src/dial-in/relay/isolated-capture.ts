import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type ExtensionContext,
  parseDialInMachineFrame,
  SandboxOperationOutcomeUnknownError,
} from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { z } from "zod";
import type { Keyring } from "../../ctx/secrets.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { currentStore } from "../../infra/database/transaction-host.js";
import { recordRelayId } from "../../infra/logging/refusal-diagnostics.js";
import { linkSignals } from "../../linked-signal.js";
import type { LocalGateway } from "../../sandbox/provider-transports/local.js";
import { DeviceRequestNotSentError, OfflineBeforeEnqueue } from "../../sandbox/request-not-sent.js";
import { SERVICE_REQUEST_MAX_MS } from "../../sandbox/service-request-budget.js";
import { isStreamBinding, type StreamBinding } from "../../sandbox/stream-binding.js";
import { signAdmission } from "../admission-mac.js";
import {
  encodeIsolated,
  HOST_LAUNCH_DEADLINE_MS,
  isolatedFrame,
  isolatedWorkBody,
  TRANSPORT_BOUND_MS,
  timedBody,
  transitClock,
} from "../envelope.js";
import { deviceReqTopic, deviceResTopic } from "../keys.js";
import {
  consumeOnceApproval,
  type ExpectedWork,
  onceApprovalOf,
  workMatches,
} from "../once-approval.js";
import { isolatedFacts, type Operation } from "./isolated-facts.js";
import {
  type AdmittedIsolated,
  admissionContext,
  ENQUEUE,
  ISOLATED_EXEC_CAPTURE_MS,
  ISOLATED_STREAM_CAPTURE_MS,
  ISOLATED_UNARY_CAPTURE_MS,
  isolatedCommand,
  isolatedRefuse,
  MissingIsolatedRoute,
  ONCE_MARKER_TTL_MS,
  RESULT,
  refused,
  sample,
  serviceCaptureMs,
} from "./isolated-scripts.js";
import { LIST_TTL_MARGIN_MS } from "./protocol.js";

export type FixtureHost = {
  redis: Redis;
  /** Signs admitted items (`admission-mac.ts`). */
  keyring: Keyring;
  bus: ExtensionContext["bus"];
  cap: () => number;
  margin: () => number;
  db: KernelDb;
  signal: AbortSignal;
};

export type CaptureWork =
  | ExpectedWork
  | { op: "service.ensure"; name: string }
  | { op: "service.request"; timeoutMs: number; answer?: true };

export type CaptureOperation = Exclude<Operation, { work: unknown }> | "work";

interface ExpectedEnvelope {
  deviceId: string;
  expectedConnectionId: string;
  maxFrameBytes: number;
  frame: ReturnType<typeof isolatedFrame>;
}

function maxCaptureTimeoutMs(operation: CaptureOperation, isStream: boolean): number {
  if (operation === "work") return ISOLATED_EXEC_CAPTURE_MS;
  if (isStream) return ISOLATED_STREAM_CAPTURE_MS;
  return ISOLATED_UNARY_CAPTURE_MS;
}

function parseCaptureOperation(
  operation: CaptureOperation,
  isWork: boolean,
  isStream: boolean,
): Operation {
  if (isWork) return { work: null };
  if (typeof operation === "string") return z.literal("lowerCeiling").parse(operation);
  if (isStream) return z.strictObject({ stream: z.string().min(1).max(256) }).parse(operation);
  return z.strictObject({ networkService: z.string().min(1).max(128) }).parse(operation);
}

function validateExpectedCaptureWork(
  expectedWork: CaptureWork | undefined,
  timeoutMs: number,
  marginMs: number,
): void {
  if (
    expectedWork?.op === "service.request" &&
    (!Number.isSafeInteger(expectedWork.timeoutMs) ||
      expectedWork.timeoutMs < 1 ||
      expectedWork.timeoutMs > SERVICE_REQUEST_MAX_MS ||
      timeoutMs > serviceCaptureMs(expectedWork.timeoutMs, marginMs))
  )
    refused();
  if (expectedWork?.op === "service.ensure" && timeoutMs > HOST_LAUNCH_DEADLINE_MS) refused();
}

function validateCaptureArgs(
  host: FixtureHost,
  deviceId: string,
  operation: CaptureOperation,
  timeoutMs: number,
  binding: StreamBinding | undefined,
  expectedWork: CaptureWork | undefined,
) {
  // Only a work capture can declare its intended operation.
  if (expectedWork !== undefined && operation !== "work") refused();
  const stream = typeof operation === "object" && "stream" in operation;
  if (
    currentStore() ||
    currentScope()?.kind !== "org" ||
    host.signal.aborted ||
    !z.uuid().safeParse(deviceId).success ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > maxCaptureTimeoutMs(operation, stream)
  )
    refused();
  // only a minted binding for this device and service captures a stream (never a plain call)
  if (
    stream !== (binding !== undefined) ||
    (binding &&
      (!isStreamBinding(binding) ||
        binding.deviceId !== deviceId ||
        binding.service !== (operation as { stream: string }).stream))
  )
    refused();
  const work = operation === "work";
  validateExpectedCaptureWork(expectedWork, timeoutMs, host.margin());
  const long = timeoutMs > ISOLATED_UNARY_CAPTURE_MS;
  const op = parseCaptureOperation(operation, work, stream);
  return { work, stream, long, op };
}

function assertExpectedWorkBody(
  parsed: ReturnType<typeof isolatedWorkBody>,
  expectedWork: CaptureWork | undefined,
  isLong: boolean,
): void {
  if (expectedWork?.op === "service.request") {
    if (parsed.op !== "service.request" || parsed.timeoutMs !== expectedWork.timeoutMs) refused();
    return;
  }
  if (expectedWork?.op === "service.ensure") {
    if (
      parsed.op !== "service.ensure" ||
      !("host" in parsed) ||
      parsed.host !== true ||
      (parsed.spec as { name: string }).name !== expectedWork.name
    )
      refused();
    return;
  }
  if (isLong && (parsed as { op: string }).op !== "exec") refused();
}

function parseSendBudget(
  wire: string,
  expected: ExpectedEnvelope,
  frame: ReturnType<typeof isolatedFrame>,
  timeoutMs: number,
): number {
  const wrapper = JSON.parse(wire);
  // A host transport times a service network lease itself. The gateway times it again
  // at the final socket send, so only the fixed bound may arrive here, and it is dropped.
  if (timedBody(wrapper?.frame?.body) && wrapper.frame.transportBoundMs !== undefined) {
    if (wrapper.frame.transportBoundMs !== TRANSPORT_BOUND_MS) refused();
    delete wrapper.frame.transportBoundMs;
  }
  const budget = z.int().positive().max(timeoutMs).parse(wrapper?.frame?.deadlineMs);
  if (!isDeepStrictEqual(wrapper, { ...expected, frame: { ...frame, deadlineMs: budget } }))
    refused();
  return budget;
}

function expectedWorkFilter(expectedWork: CaptureWork | undefined): ExpectedWork | undefined {
  if (expectedWork?.op === "service.request" || expectedWork?.op === "service.ensure")
    return undefined;
  return expectedWork;
}

async function pollIsolatedAnswer(opts: {
  run: ReturnType<typeof isolatedCommand>;
  id: string;
  maxFrameBytes: number;
  expiresAt: number;
  redis: Redis;
  live: () => void;
  check: () => Promise<void>;
  closeSubscription: () => Promise<void>;
  setWake: (fn: () => void) => void;
}) {
  for (;;) {
    opts.live();
    const result = await opts.run(RESULT);
    if (!Array.isArray(result) || result[0] === "unknown" || result[0] === "refused") refused();
    if (result[0] === "answered") {
      const reply = parseDialInMachineFrame(result[1], opts.maxFrameBytes);
      if (reply.type !== "res" || reply.id !== opts.id) refused();
      // Unsubscribing and the last authority read consume the original, shortened
      // budget too. Redis may have accepted the reply before that budget expired.
      await opts.closeSubscription();
      await opts.check();
      const end = await transitClock(() => opts.redis.time());
      if (end("end") >= opts.expiresAt) refused();
      opts.live();
      return reply;
    }
    opts.live();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 100);
      opts.setWake(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function offlineAnswer(error: unknown, deviceId: string, work?: CaptureWork) {
  if (!(error instanceof MissingIsolatedRoute) || work?.op !== "service.request" || !work.answer)
    return;
  const cause = new OfflineBeforeEnqueue(deviceId);
  return new DeviceRequestNotSentError(cause.message, { cause });
}

export async function captureIsolated(
  host: FixtureHost,
  deviceId: string,
  operation: CaptureOperation,
  timeoutMs: number,
  binding?: StreamBinding,
  expectedWork?: CaptureWork,
) {
  const { redis, db, bus, keyring } = host;
  const { work, stream, long, op } = validateCaptureArgs(
    host,
    deviceId,
    operation,
    timeoutMs,
    binding,
    expectedWork,
  );
  const deadline = performance.now() + timeoutMs;
  const lifetime = linkSignals([host.signal]);
  lifetime.deadline(timeoutMs);
  try {
    const now = await transitClock(() => redis.time());
    const queuedAt = now("start");
    let effectiveDeadline = deadline;
    const original = await sample(redis, deviceId, host.cap());
    const { holder, transport } = original;
    // A work capture binds its body at send, when the host transport hands over the frame.
    let workBody: unknown = null;
    const read = () =>
      isolatedFacts(db, deviceId, work ? { work: workBody } : op, transport, holder);
    let facts = await read();
    const { generation } = facts;
    let { pin, body } = facts;
    const id = randomUUID();
    recordRelayId(id);
    const encode = () =>
      encodeIsolated({
        type: "isolated.req.v1",
        id,
        pin,
        queuedAt,
        expiresAt: queuedAt + timeoutMs,
        request: { deadlineMs: timeoutMs, body },
      });
    // A stream sends nothing through the relay: its send stays refused (no frame is encoded).
    let encoded = work || stream ? undefined : encode();
    // the stream acts for the binding's account, which owns the device, on its own connection
    if (
      binding &&
      (pin.accountId !== binding.accountId ||
        pin.orgId !== binding.orgId ||
        pin.connectionId !== binding.connectionId)
    )
      refused();

    const route = {
      orgId: pin.orgId,
      accountId: pin.accountId,
      deviceId,
      instanceId: pin.instanceId,
      generation,
      machineId: pin.machineId,
      epoch: pin.epoch,
      connectionId: pin.connectionId,
      leaseGeneration: pin.leaseGeneration,
      maxFrameBytes: pin.maxFrameBytes,
    };
    function live() {
      const scope = currentScope();
      if (
        currentStore() ||
        scope?.kind !== "org" ||
        scope.orgId !== pin.orgId ||
        lifetime.signal.aborted ||
        performance.now() >= effectiveDeadline ||
        host.cap() < pin.maxFrameBytes
      )
        refused();
    }
    async function same() {
      live();
      if (!isDeepStrictEqual(await sample(redis, deviceId, host.cap()), original)) refused();
      live();
    }
    await same();
    let used = false;
    let attempted = false;
    let offline: DeviceRequestNotSentError | undefined;
    async function check() {
      try {
        await same();
        if (!isDeepStrictEqual(facts, await read())) refused();
        await same();
      } catch (error) {
        // Rechecks also run after send. Seal the one-shot gateway and
        // fence any concurrent send before certifying non-delivery.
        if (!attempted) {
          offline ??= offlineAnswer(error, deviceId, expectedWork);
          if (offline) {
            used = true;
            throw offline;
          }
        }
        refused();
      }
    }
    let onceSpent = false;
    let frame = encoded && isolatedFrame(encoded.item);
    let expected: ExpectedEnvelope | undefined = frame && {
      deviceId,
      expectedConnectionId: pin.connectionId,
      maxFrameBytes: pin.maxFrameBytes,
      frame,
    };
    async function bindWork(wire: string) {
      const wrapper = JSON.parse(wire);
      const parsed = isolatedWorkBody(wrapper?.frame?.body);
      assertExpectedWorkBody(parsed, expectedWork, long);
      workBody = parsed;
      const bound = await read();
      // Only the body digest may differ from the facts read at capture.
      if (!isDeepStrictEqual({ ...bound.pin, targetDigest: "" }, { ...pin, targetDigest: "" }))
        refused();
      facts = bound;
      ({ pin, body } = bound);
      encoded = encode();
      frame = isolatedFrame(encoded.item);
      expected = {
        deviceId,
        expectedConnectionId: pin.connectionId,
        maxFrameBytes: pin.maxFrameBytes,
        frame,
      };
    }
    async function send(wire: string, signal: AbortSignal) {
      if (used) refused();
      used = true;
      lifetime.follow(signal);
      let run: ReturnType<typeof isolatedCommand> | undefined;
      let unsubscribe: (() => Promise<void>) | undefined;
      let wake = () => {};
      const notify = () => wake();
      lifetime.signal.addEventListener("abort", notify, { once: true });
      try {
        // T08 shortens the admitted budget by time spent in the broker. Preserve the exact
        // shorter duration and charge it from the original transit start, never from enqueue.
        if (Buffer.byteLength(wire) > pin.maxFrameBytes + 4096) refused();
        if (work) await bindWork(wire);
        if (!encoded || !frame || !expected) refused();
        const budget = parseSendBudget(wire, expected, frame, timeoutMs);
        effectiveDeadline = deadline - timeoutMs + budget;
        const admittedBytes = encodeIsolated({
          ...encoded.item,
          expiresAt: queuedAt + budget,
          request: { deadlineMs: budget, body },
        });
        // an exec or background start is exactly the command the facade stated (its own
        // request, under a standing grant or a one-time approval), never outside the sandbox;
        // a one-time approval is the device owner's
        const approval = onceApprovalOf(body);
        if (
          !workMatches(body, expectedWorkFilter(expectedWork)) ||
          approval === null ||
          (approval && approval.accountId !== pin.accountId)
        )
          refused();
        // the MAC from the keyring is what the gateway trusts, never the bytes in Redis alone
        const admittedItem: AdmittedIsolated = {
          ...admittedBytes,
          mac: signAdmission(keyring, admissionContext(admittedBytes.item), admittedBytes.raw),
        };
        run = isolatedCommand(redis, holder, admittedItem);
        live();
        unsubscribe = await bus.subscribe(deviceResTopic(id), notify);
        await check();
        live();
        // consume the approval once, for this request and these bytes (a lost race refuses);
        // the marker outlives every capture of its command
        if (approval) {
          // from here a refusal spends the approval: the caller asks for a new one
          onceSpent = true;
          if (
            !(await consumeOnceApproval(
              redis,
              deviceId,
              approval,
              id,
              admittedItem.raw,
              ONCE_MARKER_TTL_MS,
            ))
          )
            refused();
        }
        if (offline) throw offline;
        attempted = true;
        const admitted = await run(ENQUEUE, String(host.margin()), String(LIST_TTL_MARGIN_MS));
        if (admitted !== 1) {
          attempted = false;
          refused();
        }
        live();
        void bus.publish(deviceReqTopic(deviceId), { id }).catch(() => {});
        return await pollIsolatedAnswer({
          run,
          id,
          maxFrameBytes: pin.maxFrameBytes,
          expiresAt: admittedItem.item.expiresAt,
          redis,
          live,
          check,
          closeSubscription: async () => {
            if (!unsubscribe) return;
            await unsubscribe();
            unsubscribe = undefined;
          },
          setWake: (fn) => {
            wake = fn;
          },
        });
      } catch {
        if (!attempted || !run || (await run(isolatedRefuse).catch(() => 0)) === 1)
          throw new DeviceRequestNotSentError("Isolated request refused");
        // The frame may have reached the machine: never report this as an ordinary failure.
        throw new SandboxOperationOutcomeUnknownError("The isolated device request has no answer");
      } finally {
        lifetime.signal.removeEventListener("abort", notify);
        if (unsubscribe) await unsubscribe().catch(() => {});
      }
    }
    const gateway: LocalGateway = Object.freeze({
      ...route,
      answerMarginMs: host.margin(),
      queuedAt,
      now: () => now("end"),
      uploadNow: async () => (await transitClock(() => redis.time()))("end"),
      requestId: () => id,
      current: async () => {
        await check();
        return { ...route };
      },
      send,
    });
    return {
      gateway,
      deadline,
      signal: lifetime.signal,
      check,
      dispose: () => lifetime.abort(),
      /** Whether this capture's one-time approval was spent (consumed, or already used). */
      onceSpent: () => onceSpent,
      ...(expectedWork?.op === "service.request" &&
        expectedWork.answer && { offlineBeforeEnqueue: () => offline }),
      lower: body?.op === "lowerCeiling" ? structuredClone(body.args) : undefined,
      ceiling: structuredClone(facts.expected),
      dispatchGeneration: pin.dispatchGeneration,
      network: (signal: AbortSignal) => {
        if (body?.op !== "service.network") refused();
        return send(JSON.stringify(expected), signal);
      },
    };
  } catch (error) {
    lifetime.abort();
    // Only the initial samples run here. The returned send closure owns
    // ENQUEUE and reconciles any ambiguous failure against the relay.
    const offline = offlineAnswer(error, deviceId, expectedWork);
    if (offline) throw offline;
    refused();
  }
}
