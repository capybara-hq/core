import { isIP } from "node:net";
import { type ExtensionWebSocket, LARK_SOCKET_PROFILE as profile } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { decode, encode, eventBody, Fragments, headers, invalid } from "./lark-codec.js";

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
  )
    throw new Error("socket_vendor_error");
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
  ws: ExtensionWebSocket,
  session: ReturnType<typeof discover>,
  config: Record<string, unknown>,
  deliver: (body: Uint8Array) => Promise<void>,
  signal: AbortSignal,
) {
  const fragments = new Fragments();
  const privateValues = ["ticket", "device_id", "access_key"].flatMap((key) =>
    session.target.searchParams.getAll(key),
  );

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
  signal.addEventListener("abort", close, { once: true });
  try {
    schedule();
    for await (const data of ws) {
      if (signal.aborted) return;
      if (failed || typeof data === "string") return invalid();
      const f = decode(data);
      if (f.service !== session.service) return invalid();
      if (f.method === 0 && headers(f).type === "pong") {
        waiting = false;
        if (f.payload.length) {
          const parsed = settings.safeParse(JSON.parse(Buffer.from(f.payload).toString()));
          if (!parsed.success) return invalid();
          session.policy = parsed.data;
          next = Date.now() + session.policy.PingInterval * 1000;
          schedule();
        }
        continue;
      }
      if (f.method !== 1) return invalid();
      const bytes = fragments.add(f, Date.now());
      schedule();
      if (!bytes) continue;
      const event = eventBody(bytes, config, privateValues);
      let code = 200;
      try {
        await deliver(event);
      } catch {
        code = 500;
      }
      if (signal.aborted || failed) return;
      ws.send(encode({ ...f, payload: Buffer.from(JSON.stringify({ code })) }));
    }
    if (failed || Number.isFinite(fragments.deadline)) return invalid();
  } catch {
    return invalid();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", close);
    close();
  }
}
