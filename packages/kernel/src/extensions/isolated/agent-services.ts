import { randomUUID } from "node:crypto";
import {
  DEVICE_SERVICE_MAX_MESSAGE,
  type DeviceStream,
  deviceExecTag,
  deviceServiceFilesDigest,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import {
  DEVICE_STREAM_BOUND_MAX_BYTES,
  DEVICE_STREAM_BOUND_MAX_LIFETIME_MS,
  isStreamBinding,
  takeStreamBinding,
} from "../../sandbox/stream-binding.js";
import { untilAborted } from "../../until-aborted.js";
import type { DeviceCall } from "./codecs/device-provider.js";
import { IsolatedRpcError } from "./rpc-frame.js";

/** A transport bound to one verified allocation and its opening incarnation.
 * The transport owns the agent frame, authority checks and bounded terminal close.
 */
export interface ServiceTransport {
  readonly incarnation: string;
  agent(
    verb: string,
    fields: Record<string, unknown>,
    ids?: string[],
    signal?: AbortSignal,
  ): Promise<unknown>;
  closeRelay(id: string): Promise<unknown>;
  check(): Promise<void>;
  renew(signal: AbortSignal): Promise<void>;
}

/** Both callbacks run under the transport's existing writer for the bound device. */
interface ServiceAdmission {
  admitService(
    bound: BoundDeviceCall,
    writer: string,
    accountId: string,
    name: string,
    tag: string,
  ): Promise<unknown>;
  serviceStopped(bound: BoundDeviceCall, writer: string, name: string): Promise<unknown>;
}

type DecodeBytes = (value: unknown) => Buffer;

function refuse(): never {
  throw new IsolatedRpcError("refused");
}
const chunkSize = 64 * 1024;
const data = z.strictObject({
  bytes: z.string().max(Math.ceil(chunkSize / 3) * 4),
  end: z.boolean(),
});
const closed = z.strictObject({ closed: z.literal(true) });

export function checkViewer(bound: BoundDeviceCall, service: string) {
  const s = bound.stream;
  if (
    !isStreamBinding(s) ||
    s.service !== service ||
    s.provider !== bound.provider ||
    s.orgId !== bound.orgId ||
    s.deviceId !== bound.deviceId ||
    s.holdToken !== bound.holder ||
    bound.principal.kind !== "account" ||
    bound.principal.accountId !== s.accountId ||
    bound.principal.conversationId !== s.conversationId ||
    s.expiresAt <= performance.now() ||
    !Number.isSafeInteger(s.maxBytes) ||
    s.maxBytes < 1 ||
    s.maxBytes > DEVICE_STREAM_BOUND_MAX_BYTES
  )
    refuse();
  return s;
}

// The child never receives the relay id. Sequence numbers are independent in
// each direction. There is no retry after an ambiguous send or poll.
export async function serviceRelay(
  decodeAgentBytes: DecodeBytes,
  vm: ServiceTransport,
  bound: BoundDeviceCall,
  name: string,
  timeoutMs?: number,
): Promise<DeviceStream> {
  const viewer = timeoutMs === undefined ? checkViewer(bound, name) : undefined;
  if (viewer && !takeStreamBinding(viewer)) refuse();
  const id = randomUUID(),
    generation = bound.generation;
  const incarnation = vm.incarnation;
  const identity = {
    incarnation: z.literal(incarnation),
    id: z.literal(id),
    generation: z.literal(generation),
  };
  const deadline = Math.min(
    bound.parentDeadline,
    viewer?.expiresAt ?? Infinity,
    performance.now() + (timeoutMs ?? DEVICE_STREAM_BOUND_MAX_LIFETIME_MS),
  );
  const lifetimeMs = Math.floor(deadline - performance.now());
  if (lifetimeMs <= 0) refuse();
  let remaining = viewer?.maxBytes ?? 2 * DEVICE_SERVICE_MAX_MESSAGE;
  const lifetime = linkSignals([bound.signal]);
  lifetime.deadline(lifetimeMs);
  let read = 0,
    write = 0,
    reading = false,
    sending = false,
    ended = false;
  let serving: Promise<void> | undefined;
  let finish!: (arg: { reason: string }) => void;
  const done = new Promise<{ reason: string }>((resolve) => {
    finish = resolve;
  });
  const abort = () => close("cancelled");
  function close(reason = "closed") {
    if (ended) return;
    ended = true;

    lifetime.signal.removeEventListener("abort", abort);
    lifetime.abort();
    // Only a close for this exact id can outlive the invocation. The lease
    // reaps a lost close even when the replica disappears.
    void Promise.all([vm.closeRelay(id), serving])
      .then(([value]) => z.strictObject({ ...identity, closed: z.literal(true) }).parse(value))
      .then(
        () => finish({ reason }),
        () => finish({ reason: "unconfirmed" }),
      );
  }
  async function check() {
    if (ended || performance.now() >= deadline || lifetime.signal.aborted) refuse();
    if (viewer && !(await untilAborted(viewer.holdLive(), lifetime.signal))) refuse();
    await untilAborted(vm.check(), lifetime.signal);
    if (vm.incarnation !== incarnation) refuse();
    if (ended || performance.now() >= deadline || lifetime.signal.aborted) refuse();
  }
  async function step(method: string, fields: Record<string, unknown>) {
    await check();
    const value = await untilAborted(
      vm.agent(method, { generation, incarnation, ...fields }, [id], lifetime.signal),
      lifetime.signal,
    );
    await check();
    return value;
  }
  async function poll(waitMs: number) {
    const reply = z
      .strictObject({ ...identity, seq: z.literal(read), chunk: z.union([data, closed, z.null()]) })
      .parse(await step("service.poll", { seq: read, waitMs }));
    if (reply.chunk && "closed" in reply.chunk) {
      close();
      return;
    }
    if (reply.chunk === null) return null;
    if (!waitMs) refuse();
    const bytes = decodeAgentBytes(reply.chunk.bytes);
    if (bytes.length > chunkSize || (!bytes.length && !reply.chunk.end) || bytes.length > remaining)
      refuse();
    remaining -= bytes.length;
    read++;
    return { bytes, end: reply.chunk.end };
  }
  async function readNextMessage(): Promise<Uint8Array | undefined> {
    let size = 0;
    const chunks: Buffer[] = [];
    for (;;) {
      if (reading) {
        await idle;
        continue;
      }
      reading = true;
      let next: Awaited<ReturnType<typeof poll>>;
      try {
        next = await poll(1000);
      } catch (error) {
        if (ended) return undefined;
        throw error;
      } finally {
        reading = false;
      }
      if (next === undefined) {
        if (chunks.length) refuse();
        return undefined;
      }
      if (next === null) continue;
      size += next.bytes.length;
      if (size > DEVICE_SERVICE_MAX_MESSAGE) refuse();
      chunks.push(next.bytes);
      if (next.end) break;
    }
    return Uint8Array.from(Buffer.concat(chunks, size));
  }
  async function* messages() {
    try {
      while (!ended) {
        const message = await readNextMessage();
        if (!message) return;
        yield message;
      }
    } finally {
      close();
    }
  }
  let idle: Promise<void> | undefined;
  async function serve() {
    const { signal } = lifetime;
    while (!ended) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(wake, 2500);
        function wake() {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          resolve();
        }
        signal.addEventListener("abort", wake, { once: true });
      });
      if (ended) return;
      await check();
      await vm.renew(signal);
      await check();
      if (reading) continue;
      reading = true;
      try {
        idle = poll(0).then(() => {});
        await idle;
      } finally {
        reading = false;
      }
    }
  }
  try {
    z.strictObject({ ...identity, ready: z.literal(true) }).parse(
      await step("service.open", {
        name,
        kind: viewer ? "stream" : "request",
        lifetimeMs,
        maxBytes: remaining,
      }),
    );
    lifetime.signal.addEventListener("abort", abort, { once: true });
    if (viewer) {
      serving = withOrgScope(bound.orgId, serve).catch(() => close("lost"));
    }
  } catch {
    close("failed");
    refuse();
  }
  return {
    closed: done,
    close,
    messages: messages(),
    async send(message) {
      try {
        if (sending || message.length > DEVICE_SERVICE_MAX_MESSAGE || message.length > remaining)
          refuse();
        remaining -= message.length;
        sending = true;
        for (let offset = 0; offset < message.length || offset === 0; offset += chunkSize) {
          const bytes = Buffer.from(message.subarray(offset, offset + chunkSize)).toString(
            "base64",
          );
          z.strictObject({ ...identity, seq: z.literal(write) }).parse(
            await step("service.send", {
              seq: write,
              bytes,
              end: offset + chunkSize >= message.length,
            }),
          );
          write++;
        }
      } catch {
        close("failed");
        refuse();
      } finally {
        sending = false;
      }
    },
  };
}

export async function serviceWork(
  decodeAgentBytes: DecodeBytes,
  vm: ServiceTransport,
  bound: BoundDeviceCall,
  admission: ServiceAdmission,
  writer: string,
  call: DeviceCall,
) {
  switch (call.method) {
    case "serviceStatus":
      return vm.agent("service.status", { name: call.args.name });
    case "ensureService": {
      const { spec, ifRunning } = call.args;
      if (ifRunning) return vm.agent("service.status", { name: spec.name });
      if (bound.principal.kind !== "account") refuse();
      const tag = deviceExecTag(Date.now(), randomUUID());
      const filesDigest = deviceServiceFilesDigest(spec.files);
      const files = Object.fromEntries(
        Object.entries(spec.files).map(([path, value]) => [
          path,
          Buffer.from(value).toString("base64"),
        ]),
      );
      await admission.admitService(bound, writer, bound.principal.accountId, spec.name, tag);
      const result = await vm.agent("service.ensure", { spec: { ...spec, files }, filesDigest }, [
        tag,
      ]);
      z.object({
        name: z.literal(spec.name),
        filesDigest: z.literal(filesDigest),
        state: z.literal("running"),
      }).parse(result);
      return result;
    }
    case "stopService": {
      const { name } = call.args;
      z.strictObject({ name: z.literal(name), stopped: z.literal(true) }).parse(
        await vm.agent("service.stop", { name }),
      );
      await admission.serviceStopped(bound, writer, name);
      return null;
    }
    case "serviceRequest": {
      const { name, body, timeoutMs } = call.args;
      const relay = await serviceRelay(decodeAgentBytes, vm, bound, name, timeoutMs);
      try {
        await relay.send(body);
        const answer = await relay.messages[Symbol.asyncIterator]().next();
        if (answer.done) refuse();
        return answer.value;
      } finally {
        relay.close();
        await relay.closed;
      }
    }
    case "openStream":
      return serviceRelay(decodeAgentBytes, vm, bound, call.args.target.service);
    default:
      refuse();
  }
}
