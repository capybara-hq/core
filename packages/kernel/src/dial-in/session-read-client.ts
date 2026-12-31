import type { Redis } from "ioredis";
import WebSocket from "ws";
import { independent } from "../conversations/external/service/local-read-gateway.js";
import type { LocalReadSlot } from "../conversations/external/service/local-read-slot.js";
import type { Keyring } from "../ctx/secrets.js";
import { decisionSessionAccountId, type Principal } from "../identity/principal.js";
import { linkSignals } from "../linked-signal.js";
import { untilAborted } from "../until-aborted.js";
import { type ReadPermit, readBudget } from "./gateway/session-read-exchange.js";
import { READ_HOLDER } from "./gateway-scripts.js";
import { deviceHolderAddrKey, deviceLeaseKey } from "./keys.js";
import { READ_HOP_BYTES, uuid } from "./session-read-channel.js";
import { prepareReadHop } from "./session-read-hop.js";
import { READ_PATH } from "./session-read-route.js";

type Offer = NonNullable<ReturnType<typeof prepareReadHop>>;
type Handle = Awaited<ReturnType<Offer["connect"]>>;
type Host = { redis: Pick<Redis, "eval">; ring: Keyring; actor: Principal };

async function locate(redis: Host["redis"], deviceId: string) {
  const row = await redis.eval(
    READ_HOLDER,
    2,
    deviceLeaseKey(deviceId),
    deviceHolderAddrKey(deviceId),
  );
  if (
    !Array.isArray(row) ||
    row.length !== 2 ||
    typeof row[0] !== "string" ||
    !uuid.safeParse(row[1]).success
  )
    return;
  const address: string = row[0];
  if (!/^https?:\/\/[^/?#@\\\s]+$/.test(address)) return;
  const endpoint = new URL(address);
  if (!endpoint.hostname || endpoint.username || endpoint.password || endpoint.port === "0") return;
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  endpoint.pathname = READ_PATH;
  return { endpoint, address, token: row[1] as string };
}

function connect(endpoint: URL, offer: Offer, permit: ReadPermit) {
  return new Promise<Handle>((resolve) => {
    const ms = permit.remaining();
    if (!permit.check() || ms <= 0) return resolve(undefined);
    const socket = new WebSocket(endpoint, {
      headers: { authorization: `CapybaraRead ${offer.header}` },
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: READ_HOP_BYTES,
      handshakeTimeout: ms,
    });
    const terminate = () => socket.terminate();
    socket.on("error", terminate);
    socket.once("close", () => {
      permit.signal.removeEventListener("abort", terminate);
      resolve(undefined);
    });
    permit.signal.addEventListener("abort", terminate, { once: true });
    // Install the frame listener before ws emits any upgrade head bytes.
    socket.once("open", () => resolve(offer.connect(socket)));
    if (permit.signal.aborted) terminate();
  });
}

// One authenticated session, one lease, no redirects or redispatch. The caller
// owns the returned handle until the final check and must close it on discard.
export async function connectSessionRead(
  { actor, ring, redis }: Host,
  reservation: LocalReadSlot,
  caller: ReadPermit,
) {
  const slot = Object.freeze({ ...reservation });
  if (
    actor.kind !== "user" ||
    actor.via !== "session" ||
    !actor.sessionId ||
    decisionSessionAccountId(actor) !== slot.accountId ||
    !independent(slot.orgId) ||
    !uuid.safeParse(slot.deviceId).success
  )
    return;
  const sessionId = actor.sessionId;
  const life = linkSignals([caller.signal]);
  let retained = false;
  try {
    const remaining = readBudget(
      { remainingMs: 5000, expiresAt: slot.expiresAt },
      performance.now(),
      Date.now(),
      caller.remaining.bind(caller),
    );
    const check = () =>
      !life.signal.aborted && independent(slot.orgId) && remaining() > 0 && caller.check() === true;
    if (!check()) return;
    life.deadline(remaining());
    if ((await untilAborted(caller.confirm(life.signal), life.signal)) !== true || !check()) return;
    const pin = await untilAborted(locate(redis, slot.deviceId), life.signal);
    if (!pin || !check()) return;
    const confirm = async (signal: AbortSignal) => {
      if (
        !check() ||
        signal.aborted ||
        (await untilAborted(caller.confirm(signal), signal)) !== true ||
        !check()
      )
        return false;
      const next = await untilAborted(locate(redis, slot.deviceId), signal);
      return next?.address === pin.address && next.token === pin.token && check();
    };
    const permit = { signal: life.signal, remaining, check, confirm, transitMs: caller.transitMs };
    const offer = prepareReadHop(ring, pin.address, slot, sessionId, permit);
    if (!offer) return;
    const handle = await untilAborted(connect(pin.endpoint, offer, permit), life.signal);
    if (!handle || !check()) return;
    retained = true;
    return Object.freeze({ ...handle, close: () => life.abort() });
  } catch {
    return;
  } finally {
    if (!retained) life.abort();
  }
}
