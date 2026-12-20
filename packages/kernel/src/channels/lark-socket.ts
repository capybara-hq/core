import { isIP } from "node:net";
import { type ExtensionWebSocket, LARK_SOCKET_PROFILE as profile } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import {
  decode,
  type EventRefusal,
  encode,
  eventBody,
  Fragments,
  headers,
  invalid,
  normalizeEcho,
  reflectsSecret,
} from "./lark-codec.js";

const settings = z.strictObject({
  PingInterval: z
    .number()
    .min(1)
    .max(300)
    .refine((n) => Number.isInteger(n * 1000)),
  ReconnectCount: z.number().int().min(-1),
  ReconnectInterval: z.number().min(0).max(3600),
  ReconnectNonce: z.number().min(0).max(3600),
});
const schema = z.strictObject({
  code: z.literal(0),
  msg: z.string(),
  data: z.strictObject({ URL: z.string(), ClientConfig: settings }),
});
export function discover(root: string, value: unknown, fixture?: string) {
  if (
    value &&
    typeof value === "object" &&
    "code" in value &&
    typeof value.code === "number" &&
    value.code !== 0
  ) {
    const code = value.code;
    const category =
      Number.isInteger(code) && code >= 100 && code < 600 ? Math.floor(code / 100) + "xx" : "other";
    throw new Error("socket_vendor_error_" + category);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("socket_response_invalid");
  const { URL: raw, ClientConfig: policy } = parsed.data.data;
  const bad = () => {
    throw new Error("socket_destination_invalid");
  };
  if (
    !/^wss?:\/\//.test(raw) ||
    /[\s\\#]/.test(raw) ||
    raw.split("/")[2]?.includes("@") ||
    !URL.canParse(raw)
  )
    return bad();
  const target = new URL(raw);
  if (
    !target.pathname.startsWith(profile.pathPrefix) ||
    (!fixture && isIP(target.hostname)) ||
    target.hostname.startsWith("[")
  )
    return bad();
  if (fixture) {
    if (root !== fixture || target.origin !== fixture.replace(/^http:/, "ws:")) return bad();
  } else {
    if (target.protocol !== profile.protocol || Number(target.port || 443) !== profile.port)
      return bad();
    const pattern =
      root === profile.feishuOrigin
        ? profile.feishuHostPattern
        : root === profile.larkOrigin
          ? profile.larkHostPattern
          : bad();
    if (!new RegExp(pattern).test(target.hostname)) throw new Error("socket_host_unrecognized");
  }
  const ids = target.searchParams.getAll("service_id");
  if (ids.length !== 1 || !/^\d+$/.test(ids[0] ?? "") || Number(ids[0]) > 0x7fffffff) return bad();
  return { target, service: Number(ids[0]), policy };
}

export async function serve(
  ws: ExtensionWebSocket & { guardIdleMs?: number },
  session: ReturnType<typeof discover>,
  config: Record<string, unknown>,
  deliver: (body: Uint8Array) => Promise<void>,
  signal: AbortSignal,
  refuse?: (event: EventRefusal) => Promise<void>,
  unknownFrame: () => void = () => {},
) {
  const fragments = new Fragments();
  const urlValues = ["ticket", "device_id", "access_key"].flatMap((key) =>
    session.target.searchParams.getAll(key),
  );

  // Short device IDs can occur inside ordinary messages. Only match them
  // as whole string values, while configured secrets always match substrings.
  const exact = new Set<string>();
  const privateValues: string[] = [];
  for (const raw of urlValues) {
    const value = normalizeEcho(raw);
    if (!value) continue;
    if ([...value].length >= 16) privateValues.push(value);
    else {
      exact.add(value);
      exact.add(encodeURIComponent(value));
    }
  }
  for (const secret of [config.appSecret, config.verificationToken, config.encryptKey])
    if (typeof secret === "string") privateValues.push(secret);
  const receiptSecrets = [...privateValues, ...exact];
  const idle = ws.guardIdleMs ?? Infinity;
  let unknownCount = 0;
  let timer: NodeJS.Timeout | undefined,
    waiting = false,
    failed = false,
    next = 0;
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      ws.close();
    }
  };
  const schedule = () => {
    clearTimeout(timer);
    const now = Date.now();
    if (signal.aborted) return close();
    try {
      if (now >= fragments.deadline) return invalid();
      if (now >= next) {
        if (waiting) return invalid();
        ws.send(
          encode({
            SeqID: 0,
            LogID: 0,
            service: session.service,
            method: 0,
            headers: [{ key: "type", value: "ping" }],
            payload: Buffer.alloc(0),
          }),
        );
        waiting = true;
        next = now + session.policy.PingInterval * 1000;
      }
      timer = setTimeout(schedule, Math.min(next, fragments.deadline) - now);
      timer.unref();
    } catch {
      failed = true;
      close();
    }
  };
  // Keep reading pongs while preserving ordered, bounded delivery. Backpressure
  // beyond this queue closes the socket and leaves unaccepted events unacked.
  let pending = Promise.resolve(),
    count = 0,
    queuedBytes = 0;
  const enqueue = (frame: ReturnType<typeof decode>, bytes: Buffer, id: string) => {
    const size = bytes.length + frame.payload.length;
    count++;
    queuedBytes += size;
    if (count > 32 || queuedBytes > 2 * 1024 * 1024) return invalid();
    pending = pending
      .then(async () => {
        if (signal.aborted || failed || closed) return;
        const event = eventBody(bytes, config.encryptKey, privateValues, exact);
        let code = 200;
        if (typeof event === "string") {
          const messageId =
            /^[a-zA-Z0-9_-]{1,128}$/.test(id) && !reflectsSecret(id, receiptSecrets)
              ? id
              : "redacted";
          // Persistence is required before consuming a refusal. On storage
          // failure close without acknowledging so a new holder can retry.
          if (!refuse) return invalid();
          await refuse({ messageId, reason: event });
        } else {
          try {
            await deliver(event);
          } catch {
            code = 500;
          }
        }
        if (!signal.aborted && !failed && !closed)
          ws.send(encode({ ...frame, payload: Buffer.from(JSON.stringify({ code })) }));
      })
      .catch(() => {
        failed = true;
        close();
      })
      .finally(() => {
        count--;
        queuedBytes -= size;
      });
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    if (session.policy.PingInterval * 1000 >= idle) throw new Error("socket_response_invalid");
    schedule();
    for await (const data of ws) {
      if (signal.aborted) return;
      if (failed || typeof data === "string") return invalid();
      const f = decode(data);
      const h = headers(f);
      if (f.service !== session.service || !h.type || (f.method !== 0 && f.method !== 1))
        return invalid();
      if (f.method === 0 && h.type === "pong") {
        waiting = false;
        if (f.payload.length) {
          const parsed = settings.safeParse(JSON.parse(Buffer.from(f.payload).toString()));
          if (!parsed.success || parsed.data.PingInterval * 1000 >= idle) return invalid();
          session.policy = parsed.data;
          next = Date.now() + session.policy.PingInterval * 1000;
          schedule();
        }
        continue;
      }
      if (f.method !== 1 || h.type !== "event") {
        unknownFrame();
        // One shared allowance for unknown control and data frames per socket.
        if (++unknownCount > 32) return invalid();
        continue;
      }
      const bytes = fragments.add(f, Date.now());
      schedule();
      if (bytes && h.message_id) enqueue(f, bytes, h.message_id);
    }
    await pending;
    if (!signal.aborted && (failed || Number.isFinite(fragments.deadline))) return invalid();
  } catch (e) {
    if (e instanceof Error && e.message === "socket_response_invalid")
      throw new Error("socket_response_invalid");
    return invalid();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", close);
    close();
    await pending;
  }
}
