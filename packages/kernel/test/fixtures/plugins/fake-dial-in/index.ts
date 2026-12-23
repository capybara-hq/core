import {
  assertDeviceServiceUploadAck,
  DEVICE_PROVIDER_EXTENSION_POINT,
  DeviceAccessError,
  type DeviceConsentRefusalReason,
  DeviceOfflineError,
  type DeviceProvider,
  type DeviceReport,
  type DeviceServiceStatus,
  defineExtension,
  deviceServiceFilesDigest,
  FileSystemGoneError,
  type FileSystemHandle,
  isDeviceOfflineError,
  ProjectPathRefusedError,
  parseHostServiceStop,
  parseMachineConsent,
  parseTreeStop,
  planDeviceServiceUpload,
  SandboxGoneError,
  type SandboxHandle,
  SandboxScopeDeniedError,
  ToolError,
} from "@capybara-hq/plugin-sdk";

import { parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** Test-only owner provider. The fake handles use the authenticated device ID. */
const PROTOCOL = "fake-dial-in/1";
const NAME_PREFIX = "cap-device-";
const HELLO_TTL_SECONDS = 3600;
/** The time a machine has to answer a relayed operation beyond the operation's own limit. */
const SLACK_MS = 5000;
const DEFAULT_TIMEOUT_MS = 30000;
/**
 * A host start's limit: the machine may wait up to 90 s for its owner's answer in a dialog, then
 * starts the service.
 */
const HOST_START_TIMEOUT_MS = 100_000;

interface StoredHello {
  revision: string;
  outsideSandbox: boolean;
  perOperationHosts?: boolean;
  openPublic?: boolean;
  background?: boolean;
  home?: string;
}

/** The support facts of a hello body that an `event` frame keeps. */
function supportFacts(body: Record<string, unknown> | StoredHello | null): Partial<StoredHello> {
  const b = (body ?? {}) as Record<string, unknown>;
  return {
    ...(b.perOperationHosts === false && { perOperationHosts: false }),
    ...(b.openPublic === true && { openPublic: true }),
    ...(b.background === true && { background: true }),
    ...(typeof b.home === "string" && { home: b.home }),
  };
}

/** The machine's refusal `{ error: { kind, message } }` as the provider error it stands for. */
function refusal(deviceId: string, answer: unknown): Error | null {
  if (!isRecord(answer) || !isRecord(answer.error) || typeof answer.error.kind !== "string")
    return null;
  const message = typeof answer.error.message === "string" ? answer.error.message : "refused";
  switch (answer.error.kind) {
    case "gone":
      return new SandboxGoneError(message);
    case "fileSystemGone":
      return new FileSystemGoneError(message);
    case "refused":
      return new ProjectPathRefusedError({
        en: message,
        ...(typeof answer.error.zh === "string" && { zh: answer.error.zh }),
      });
    case "offline":
      return new DeviceOfflineError(deviceId);
    case "tool":
      return new ToolError(message);
    case "scopeDenied":
      return new SandboxScopeDeniedError(message);
    default:
      return new Error(message);
  }
}

const bytes = (b64: string): Uint8Array => Buffer.from(b64, "base64");

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deviceIdOfName(name: string): string {
  return name.startsWith(NAME_PREFIX) ? name.slice(NAME_PREFIX.length) : name;
}

export default defineExtension(
  withFixturePurposes({
    name: "fake-dial-in",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [DEVICE_PROVIDER_EXTENSION_POINT],
    permissions: {
      kv: true,
      bus: true,
      dialIn: { protocol: PROTOCOL },
      http: [
        { method: "POST", path: "/request", access: "public" },
        { method: "GET", path: "/online", access: "public" },
        { method: "GET", path: "/capacity", access: "public" },
        { method: "POST", path: "/stream", access: "public" },
      ],
    },
    setup(ctx) {
      const helloKey = (deviceId: string) => `hello:${deviceId}`;
      const readHello = async (deviceId: string): Promise<StoredHello | null> => {
        const raw = await ctx.kv.get(helloKey(deviceId));
        return raw === null ? null : (JSON.parse(raw) as StoredHello);
      };
      const writeHello = (deviceId: string, hello: StoredHello) =>
        ctx.kv.set(helloKey(deviceId), JSON.stringify(hello), { ttlSeconds: HELLO_TTL_SECONDS });
      const reportChanged = (deviceId: string): Promise<void> =>
        ctx.devices.reportChanged(deviceId);
      /** Keeps the connection info of the last `kind` callback as `<kind>-connection:<deviceId>`. */
      const keepConnection = (kind: string, deviceId: string, connection: unknown) =>
        ctx.kv.set(`${kind}-connection:${deviceId}`, JSON.stringify(connection), {
          ttlSeconds: HELLO_TTL_SECONDS,
        });

      const relay = async (
        deviceId: string,
        op: string,
        args: unknown,
        signal: AbortSignal,
        timeoutMs = DEFAULT_TIMEOUT_MS,
      ): Promise<unknown> => {
        const answer = await ctx.dialIn.request(
          deviceId,
          { op, args },
          { timeoutMs: timeoutMs + SLACK_MS, signal },
        );
        const refused = refusal(deviceId, answer);
        if (refused !== null) throw refused;
        return answer;
      };
      const relayHandle = (h: SandboxHandle, op: string, args: unknown, signal: AbortSignal) =>
        relay(h.id, op, args, signal);

      /** A device service op as the machine takes it; its `result`, or its refusal thrown. */
      const serviceCall = async (
        deviceId: string,
        body: Record<string, unknown>,
        signal: AbortSignal,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        expectedConnectionId?: string,
      ): Promise<unknown> => {
        const answer = await ctx.dialIn.request(deviceId, body, {
          ...(expectedConnectionId && { expectedConnectionId }),
          timeoutMs: timeoutMs + SLACK_MS,
          signal,
        });
        if (!isRecord(answer)) throw new Error("the machine sent no service answer");
        if (answer.ok === true) return answer.result;
        const error = isRecord(answer.error) ? answer.error : {};
        const message = typeof error.message === "string" ? error.message : "refused";
        // the machine's reason and prompt passed through unread, as device-local does: the kernel
        // validates them and writes its own text
        if (error.kind === "consent_needed")
          throw new DeviceAccessError("host_consent_missing", message, {
            details: {
              reason: error.reason as DeviceConsentRefusalReason,
            },
          });
        throw new Error(message);
      };
      const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64");

      const provider: DeviceProvider = {
        declarations: {
          owner: true,
          privateHosts: true,
          hostServices: true,
          outsideSandbox: true,
          egressAllowlist: false,
        },
        async lowerCeiling(device, args, signal) {
          return parseMachineConsent(await relay(device.deviceId, "lowerCeiling", args, signal));
        },
        async stopTree(h, args, signal) {
          return parseTreeStop(await relayHandle(h, "stopTree", args, signal), args);
        },
        async report(device, signal): Promise<DeviceReport> {
          void signal;
          const hello = await readHello(device.deviceId);
          return {
            revision: hello?.revision ?? "0",
            description: { en: "Fake dial-in device" },
            home: hello?.home ?? null,
            limits: [],
            reset: false,
          };
        },
        dialIn: {
          async onHello(deviceId, hello, _signal, connection) {
            await keepConnection("hello", deviceId, connection);
            const body = isRecord(hello) ? hello : {};
            if (typeof body.refuse === "string")
              return { ok: false, code: "fake.refused", message: body.refuse };
            await writeHello(deviceId, {
              revision: typeof body.revision === "string" ? body.revision : "0",
              outsideSandbox: body.outsideSandbox === true,
              ...supportFacts(body),
            });
            await reportChanged(deviceId);
            return { ok: true };
          },
          async onFrame(deviceId, frame, connection) {
            await keepConnection("frame", deviceId, connection);
            await ctx.kv.set(`frame:${deviceId}`, JSON.stringify(frame), {
              ttlSeconds: HELLO_TTL_SECONDS,
            });
            // a provider that never finishes handling (the gateway bounds the backlog)
            if (isRecord(frame) && frame.hang === true) await new Promise(() => {});
            if (isRecord(frame) && typeof frame.hang === "string") {
              while (!(await ctx.kv.get(frame.hang)))
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            if (isRecord(frame) && frame.op === "service.event") {
              const seqs = JSON.parse((await ctx.kv.get(`service-seqs:${deviceId}`)) ?? "[]");
              await ctx.kv.set(`service-seqs:${deviceId}`, JSON.stringify([...seqs, frame.seq]), {
                ttlSeconds: HELLO_TTL_SECONDS,
              });
            }
            if (!isRecord(frame) || typeof frame.revision !== "string") return;
            const hello = await readHello(deviceId);
            await writeHello(deviceId, {
              ...supportFacts(hello),
              outsideSandbox:
                typeof frame.outsideSandbox === "boolean"
                  ? frame.outsideSandbox
                  : (hello?.outsideSandbox ?? false),
              revision: frame.revision,
            });
            await reportChanged(deviceId);
          },
          async onClose(deviceId, reason, connection) {
            // A test can suspend just the old connection while a second replica takes over.
            if (
              reason === "replaced" &&
              (await ctx.kv.get(`hold-close:${deviceId}`)) === connection.connectionId
            ) {
              let release!: () => void;
              const resumed = new Promise<void>((resolve) => {
                release = resolve;
              });
              const unsubscribe = await ctx.bus.subscribe(
                `resume-close.${connection.connectionId}`,
                release,
              );
              try {
                await keepConnection("closing", deviceId, connection);
                await resumed;
              } finally {
                await unsubscribe();
              }
            }
            // the connection first: a test that sees `closed:` finds its connection kept too
            await keepConnection("closed", deviceId, connection).then(() =>
              ctx.kv.set(`closed:${deviceId}`, reason, { ttlSeconds: HELLO_TTL_SECONDS }),
            );
          },
        },
        async createFileSystem({ name, limits, signal }): Promise<FileSystemHandle> {
          const id = deviceIdOfName(name);
          await relay(id, "createFileSystem", { name, limits }, signal);
          return { id };
        },
        async destroyFileSystem(fs, signal) {
          await relay(fs.id, "destroyFileSystem", {}, signal);
        },
        async destroyFileSystemByName(name, signal) {
          await relay(deviceIdOfName(name), "destroyFileSystemByName", { name }, signal);
        },
        async create({ name, image, limits, rules, fileSystem, signal }): Promise<SandboxHandle> {
          const id = deviceIdOfName(name);
          const { roots } = parseOpResult(
            "create",
            await relay(id, "create", { name, image, limits, rules, fileSystem }, signal),
          );
          return { id, roots };
        },
        async resume(h, args, signal) {
          return parseOpResult("resume", await relayHandle(h, "resume", args, signal)).state;
        },
        async suspend(h, signal) {
          await relayHandle(h, "suspend", {}, signal);
        },
        async destroy(h, signal) {
          await relayHandle(h, "destroy", {}, signal);
        },
        async destroyByName(name, signal) {
          await relay(deviceIdOfName(name), "destroyByName", { name }, signal);
        },
        async kill(h, args, signal) {
          const result = parseOpResult("kill", await relayHandle(h, "kill", args, signal));
          const sent = new Set(args.tags);
          if ([...result.killed, ...result.stopped].some((tag) => !sent.has(tag)))
            throw new Error("Unexpected tag in kill response");
          return result;
        },
        async exec(h, args, signal) {
          return parseOpResult("exec", await relay(h.id, "exec", args, signal, args.timeoutMs));
        },
        async startBackground(h, args, signal) {
          return parseOpResult(
            "backgroundStart",
            await relayHandle(h, "backgroundStart", args, signal),
          );
        },
        async backgroundStatus(h, args, signal) {
          return parseOpResult(
            "backgroundStatus",
            await relayHandle(h, "backgroundStatus", args, signal),
          );
        },
        async backgroundTail(h, args, signal) {
          return parseOpResult(
            "backgroundTail",
            await relayHandle(h, "backgroundTail", args, signal),
          );
        },
        async readFile(h, args, signal) {
          const result = parseOpResult("readFile", await relayHandle(h, "readFile", args, signal));
          return result === null
            ? null
            : { data: bytes(result.dataB64), truncated: result.truncated };
        },
        async writeFile(h, { bytes: data, ...args }, signal) {
          await relayHandle(h, "writeFile", { ...args, dataB64: b64(data) }, signal);
        },
        async stat(h, args, signal) {
          return parseOpResult("stat", await relayHandle(h, "stat", args, signal));
        },
        async list(h, path, { limit, signal }) {
          return (await relayHandle(h, "list", { path, limit }, signal)) as {
            entries: { name: string; isDir: boolean }[];
            truncated: boolean;
          } | null;
        },
        async scan(h, base, { signal }) {
          return (await relayHandle(h, "scan", { base }, signal)) as {
            path: string;
            suggestedName: string;
          }[];
        },
        async ensureService(h, spec, opts, signal) {
          if (opts?.ifRunning === true)
            return (await serviceCall(
              h.id,
              {
                op: "service.ensure",
                rules: opts.rules,
                spec: { name: spec.name },
                ifRunning: true,
              },
              signal,
            )) as DeviceServiceStatus;
          const body = {
            op: "service.ensure",
            rules: opts.rules,
            spec: {
              name: spec.name,
              entry: spec.entry,
              args: spec.args,
              ...(spec.env !== undefined && { env: spec.env }),
            },
            filesDigest: deviceServiceFilesDigest(spec.files),
            ...(spec.host === true && { host: true }),
            ...(opts.placement && { placement: opts.placement }),
          };
          const timeout = spec.host === true ? HOST_START_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
          const raw = await ctx.kv.get(`hello-connection:${h.id}`);
          const info: unknown = raw && JSON.parse(raw);
          const capacity = await ctx.dialIn.capacity(h.id);
          if (!capacity || !isRecord(info) || typeof info.connectionId !== "string")
            throw new DeviceOfflineError(h.id);
          const plan = planDeviceServiceUpload(
            body,
            spec.files,
            crypto.randomUUID(),
            capacity.maxFrameBytes,
            timeout + SLACK_MS,
          );
          for (const chunk of plan.chunks) {
            const receipt = await serviceCall(
              h.id,
              { ...chunk },
              signal,
              timeout,
              info.connectionId,
            );
            assertDeviceServiceUploadAck(chunk, receipt);
          }
          return (await serviceCall(
            h.id,
            plan.upload
              ? { ...body, upload: plan.upload }
              : { ...body, spec: { ...body.spec, files: plan.inline } },
            signal,
            timeout,
            info.connectionId,
          )) as DeviceServiceStatus;
        },
        async stopHostService(h, input, signal) {
          const stop = parseHostServiceStop(input);
          const pin = async () => {
            const raw = await ctx.kv.get(`hello-connection:${h.id}`);
            const info: unknown = raw && JSON.parse(raw);
            if (
              !isRecord(info) ||
              info.machineId !== stop.machineId ||
              typeof info.connectionId !== "string"
            )
              throw new SandboxGoneError("Host stop enrollment changed");
            return info.connectionId;
          };
          const connectionId = await pin();
          const result = await serviceCall(
            h.id,
            { op: "service.stopHost", ...stop },
            signal,
            DEFAULT_TIMEOUT_MS,
            connectionId,
          );
          if ((await pin()) !== connectionId)
            throw new SandboxGoneError("Host stop connection changed");
          return parseHostServiceStop(result, stop);
        },
        async stopService(h, name, signal) {
          await serviceCall(h.id, { op: "service.stop", name }, signal);
        },
        async serviceStatus(h, name, signal) {
          return (await serviceCall(
            h.id,
            { op: "service.status", name },
            signal,
          )) as DeviceServiceStatus;
        },
        async serviceRequest(h, name, body, opts) {
          const result = (await serviceCall(
            h.id,
            {
              op: "service.request",
              name,
              body: b64(body),
              timeoutMs: opts.timeoutMs,
              ...(opts.admission && { admission: opts.admission }),
            },
            opts.signal,
            opts.timeoutMs,
          )) as { body?: unknown } | null;
          if (typeof result?.body !== "string") throw new Error("the machine sent no answer body");
          return bytes(result.body);
        },
        // a stream to a device service rides the dial-in channel: the machine gets the open body
        // `{ service }` (only the gateway replica holding the machine's socket opens it)
        async openStream(h, target, signal) {
          return ctx.dialIn.openStream(h.id, { service: target.service }, { signal });
        },
      };
      ctx.provide(DEVICE_PROVIDER_EXTENSION_POINT, provider);

      // test seams: ctx.dialIn called on whichever replica serves the route
      ctx.http.registerRouter({
        "POST /request": async (req) => {
          const input = (await req.json()) as {
            deviceId: string;
            body: unknown;
            timeoutMs?: number;
          };
          try {
            const body = await ctx.dialIn.request(input.deviceId, input.body, {
              timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
              signal: req.signal,
            });
            return Response.json({ ok: true, body });
          } catch (e) {
            const error = {
              name: e instanceof Error ? e.name : "Error",
              message: e instanceof Error ? e.message : String(e),
              ...(isRecord(e) && typeof e.code === "string" && { code: e.code }),
              offline: isDeviceOfflineError(e),
            };
            await ctx.kv.set(`request-error:${input.deviceId}`, JSON.stringify(error), {
              ttlSeconds: HELLO_TTL_SECONDS,
            });
            return Response.json({ ok: false, error });
          }
        },
      });
      ctx.http.registerRouter({
        "POST /stream": async (req) => {
          const input = (await req.json()) as { deviceId: string; body: unknown; message?: string };
          try {
            const stream = await ctx.dialIn.openStream(input.deviceId, input.body, {
              signal: req.signal,
            });
            let echo: string | null = null;
            if (input.message !== undefined) {
              await stream.send(new TextEncoder().encode(input.message));
              for await (const m of stream.messages) {
                echo = new TextDecoder().decode(m);
                break;
              }
            }
            stream.close("done");
            return Response.json({ ok: true, echo });
          } catch (e) {
            return Response.json({
              ok: false,
              error: {
                name: e instanceof Error ? e.name : "Error",
                message: e instanceof Error ? e.message : String(e),
                ...(isRecord(e) && typeof e.code === "string" && { code: e.code }),
              },
            });
          }
        },
      });
      ctx.http.registerRouter({
        "GET /online": async (req) => {
          const deviceId = new URL(req.url).searchParams.get("deviceId") ?? "";
          return Response.json({ online: await ctx.dialIn.online(deviceId) });
        },
      });
      ctx.http.registerRouter({
        "GET /capacity": async (req) => {
          const deviceId = new URL(req.url).searchParams.get("deviceId") ?? "";
          try {
            return Response.json({ ok: true, capacity: await ctx.dialIn.capacity(deviceId) });
          } catch (e) {
            return Response.json({
              ok: false,
              error: {
                name: e instanceof Error ? e.name : "Error",
                message: e instanceof Error ? e.message : String(e),
              },
            });
          }
        },
      });
    },
  }),
);
