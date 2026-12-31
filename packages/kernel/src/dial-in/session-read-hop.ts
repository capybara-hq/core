import { randomUUID } from "node:crypto";
import {
  MACHINE_CONSENT_EPOCH_RE,
  MACHINE_CONSENT_MAX_REVISION,
  parseLocalSessionReadReady,
  parseLocalSessionReadReply,
} from "@capybara-hq/plugin-sdk";
import type WebSocket from "ws";
import { z } from "zod";
import type { openLocalReadHolder } from "../conversations/external/service/local-read-holder.js";
import type { LocalReadRoute } from "../conversations/external/service/local-read-permit.js";
import type { LocalReadSlot } from "../conversations/external/service/local-read-slot.js";
import type { Keyring } from "../ctx/secrets.js";
import { currentScope, withOrgScope } from "../infra/database/org-scope.js";
import { currentStore } from "../infra/database/transaction-host.js";
import { untilAborted } from "../until-aborted.js";
import { type ReadPermit, readBudget } from "./gateway/session-read-exchange.js";
import {
  type acceptReadHop,
  issueOffer,
  READ_HOP_TRANSIT_MS,
  type ReadChannel,
  readChannel,
  uuid,
} from "./session-read-channel.js";

export { acceptReadHop } from "./session-read-channel.js";

type Holder = NonNullable<Awaited<ReturnType<typeof openLocalReadHolder>>>;
type Admission = NonNullable<ReturnType<typeof acceptReadHop>>;
type Open = (
  slot: LocalReadSlot,
  sessionId: string,
  permit: ReadPermit,
) => Promise<Holder | undefined>;
const opening = z.strictObject({
  sessionId: uuid,
  transitMs: z.number().int().positive().lt(5000),
  slot: z.strictObject({
    orgId: uuid,
    deviceId: uuid,
    accountId: uuid,
    conversationId: uuid,
    requestId: uuid,
    ownerStamp: z.string().regex(/^[0-9a-f]{64}$/),
    method: z.enum(["readLocalCommands", "readLocalGoal"]),
    sequence: z
      .string()
      .regex(/^[1-9][0-9]{0,18}$/)
      .refine((v) => BigInt(v) <= 9223372036854775807n),
    expiresAt: z.number().int().positive(),
  }),
});
const registration = z.strictObject({
  machineId: uuid,
  connectionId: uuid,
  epoch: z.string().regex(MACHINE_CONSENT_EPOCH_RE),
  consentRevision: z.number().int().positive().max(MACHINE_CONSENT_MAX_REVISION),
  ready: z.unknown(),
});
function routeOf(value: unknown): LocalReadRoute {
  const row = registration.parse(value);
  const ready = parseLocalSessionReadReady(row.ready);
  if (!ready) throw Error("Unavailable");
  return Object.freeze({ ...row, ready: Object.freeze(ready) });
}
function revisionCheck(
  channel: ReadChannel,
  revision: string | null,
  valid: () => Promise<boolean>,
) {
  let used = false;
  return async () => {
    if (used || !revision) return false;
    used = true;
    try {
      if (!(await valid())) return false;
      channel.send("check", revision);
      return (await channel.receive("checked")) === true && (await valid());
    } catch {
      return false;
    } finally {
      channel.close();
    }
  };
}
function handle(
  channel: ReadChannel,
  slot: LocalReadSlot,
  route: LocalReadRoute,
  deviceTransit: number,
  valid: () => Promise<boolean>,
) {
  let used = false;
  return Object.freeze({
    route,
    close: channel.close,
    async dispatch(key: string) {
      if (used) return;
      used = true;
      let retained = false;
      try {
        if (!uuid.safeParse(key).success || !(await valid())) return;
        if (channel.remaining() <= deviceTransit + READ_HOP_TRANSIT_MS) return;
        channel.send("dispatch", key);
        const result = parseLocalSessionReadReply(await channel.receive("result"));
        if (
          result?.kind !== "result" ||
          result.requestId !== slot.requestId ||
          result.method !== slot.method ||
          result.launchId !== route.ready.launchId ||
          result.placementId !== route.ready.placementId ||
          result.readConnectionId !== route.ready.readConnectionId ||
          !(await valid())
        )
          return;
        retained = result.revision !== null;
        return { result, check: revisionCheck(channel, result.revision, valid) };
      } catch {
        return;
      } finally {
        if (!retained) channel.close();
      }
    },
  });
}

// Keep the route on the kernel side. Never expose the session or the
// one-use permit key to the device or to a provider implementation.
export function prepareReadHop(
  ring: Keyring,
  address: string,
  reservation: LocalReadSlot,
  sessionId: string,
  caller: ReadPermit,
) {
  try {
    const { slot, transitMs } = opening.parse({
      slot: reservation,
      sessionId,
      transitMs: caller.transitMs,
    });
    const start = performance.now();
    const wall = Date.now();
    const remaining = readBudget(
      { remainingMs: 5000, expiresAt: slot.expiresAt },
      start,
      wall,
      caller.remaining.bind(caller),
    );
    const deviceTransit = Math.max(READ_HOP_TRANSIT_MS, transitMs);
    const canForward = () => remaining() > deviceTransit + READ_HOP_TRANSIT_MS;
    if (caller.signal.aborted || caller.check() !== true || !canForward()) return;
    const { header, id } = issueOffer(ring, address, remaining);
    let used = false;
    return Object.freeze({
      header,
      async connect(socket: WebSocket) {
        if (used) {
          socket.terminate();
          return;
        }
        used = true;
        const channel = readChannel(socket, { ring, id, remaining }, caller.signal);
        const live = () => channel.live() && caller.check() === true && channel.live();
        const valid = async () =>
          live() &&
          (await untilAborted(caller.confirm(channel.signal), channel.signal)) === true &&
          live();
        try {
          channel.setChallenge(await channel.receive("challenge"));
          if (!(await valid())) throw Error("Unavailable");
          channel.send("open", { slot, sessionId, transitMs });
          const route = routeOf(await channel.receive("route"));
          if (!(await valid())) throw Error("Unavailable");
          return handle(channel, slot, route, deviceTransit, valid);
        } catch {
          channel.close();
          return;
        }
      },
    });
  } catch {
    return;
  }
}

async function sendResult(channel: ReadChannel, holder: Holder) {
  channel.send("route", routeOf(holder.route));
  const key = uuid.parse(await channel.receive("dispatch"));
  if (!channel.live()) throw Error("Unavailable");
  const answer = await untilAborted(holder.dispatch(key), channel.signal);
  if (!answer) throw Error("Unavailable");
  const { revision } = answer.result;
  channel.send("result", answer.result);
  return revision ? { revision, check: answer.check } : undefined;
}

async function respond(channel: ReadChannel, holder: Holder) {
  // The pending check retains only an opaque revision and a verifier.
  const pending = await sendResult(channel, holder);
  if (!pending) return;
  if ((await channel.receive("check")) !== pending.revision || !channel.live())
    throw Error("Unavailable");
  channel.send("checked", await untilAborted(pending.check(), channel.signal));
  // The caller closes after its last authority check. Closing here would race
  // delivery of the final frame. The channel deadline still bounds this wait.
}

export async function serveReadHop(socket: WebSocket, admission: Admission, open: Open) {
  const channel = readChannel(socket, admission);
  let holder: Holder | undefined;
  try {
    const challenge = randomUUID();
    channel.send("challenge", challenge);
    channel.setChallenge(challenge);
    const { slot, sessionId, transitMs } = opening.parse(await channel.receive("open"));
    // Only a verified open envelope can select the gateway's org scope.
    // Keep it across dispatch and the final check, outside any transaction.
    if (currentScope() || currentStore() || !channel.live()) throw Error("Unavailable");
    await withOrgScope(slot.orgId, async () => {
      holder = await untilAborted(
        open(slot, sessionId, {
          signal: channel.signal,
          remaining: channel.remaining,
          transitMs: Math.max(READ_HOP_TRANSIT_MS, transitMs),
          check: channel.live,
          confirm: async () => channel.live(),
        }),
        channel.signal,
      );
      if (!holder) throw Error("Unavailable");
      await respond(channel, holder);
    });
  } catch {
    channel.close();
  } finally {
    holder?.close();
  }
}
