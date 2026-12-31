import { randomUUID } from "node:crypto";
import type { LocalSessionReadRequest } from "@capybara-hq/plugin-sdk";
import type { LocalReadRoute } from "../../src/conversations/external/service/local-read-permit.js";
import type { LocalReadSlot } from "../../src/conversations/external/service/local-read-slot.js";
import { captureSessionReadOffer } from "../../src/dial-in/gateway/session-read-binding.js";
import { currentStore } from "../../src/infra/database/transaction-host.js";
import { restartSocket } from "../dial-in/restart-binding-fixture.js";
import { sessionEcho } from "../dial-in/session-read-request.js";

export function readSocket(route: LocalReadRoute, slot: LocalReadSlot) {
  const s = restartSocket();
  const { deviceId, accountId, orgId } = slot;
  const { machineId, connectionId, epoch, consentRevision } = route;
  Object.assign(s.conn.identity, { deviceId, accountId, orgId, machineId });
  Object.assign(s.conn, { deviceId, connectionId, helloEpoch: epoch });
  Object.assign((s.hello.body as { consent: object }).consent, {
    epoch,
    revision: consentRevision,
  });
  s.features.splice(1, 1, "localSessionReadV1");
  const bind = captureSessionReadOffer(s.conn, s.hello);
  const lane = bind?.({ ...s.start(), machineId, connectionId, localSessionReadV1: true });
  if (!lane) throw new Error("missing lane");
  lane.register(route.ready);
  const frames: LocalSessionReadRequest[] = [];
  const nested: boolean[] = [];
  const revision = randomUUID();
  s.conn.socket.send = (text) => {
    const req: LocalSessionReadRequest = JSON.parse(text).body;
    frames.push(req);
    nested.push(!!currentStore());
    const echo = { ...sessionEcho(req), method: "readLocalGoal" as const, revision };
    if (req.kind === "read")
      lane.receive({ ...echo, kind: "result", observation: { state: "absent" } });
    else lane.receive({ ...echo, kind: "checked", current: true });
  };
  return { conn: { identity: s.conn.identity, sessionReads: lane }, frames, nested };
}
