import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type LocalSessionReadReady, parseLocalSessionReadReady } from "@capybara-hq/plugin-sdk";
import type { Principal } from "../../../identity/principal.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { PermissionAuthorityLock } from "../../../sandbox/permission-authority-lock.js";
import { canonicalJson } from "../../../tools/canonical-json.js";
import { currentLocalReadBinding, type LocalReadBinding } from "./local-read-binding.js";
import { type LocalReadSlot, lockPendingLocalRead } from "./local-read-slot.js";

type Host = {
  db: KernelDb;
  actor: Principal;
  authority: Pick<PermissionAuthorityLock, "acquire">;
};

// Supplied by the authenticated socket holder, never by the browser or provider.
export type LocalReadRoute = Readonly<{
  machineId: string;
  connectionId: string;
  consentRevision: number;
  epoch: string;
  ready: LocalSessionReadReady;
}>;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function registration(route: LocalReadRoute) {
  const { machineId, connectionId, consentRevision, epoch } = route;
  const ready = parseLocalSessionReadReady(route.ready);
  if (!ready || typeof connectionId !== "string" || !uuid.test(connectionId)) return;
  return { machineId, connectionId, consentRevision, epoch, ready };
}

async function handoff(
  { db, authority, actor }: Host,
  reservation: LocalReadSlot,
  route: LocalReadRoute,
  key: string,
  action: { kind: "issue"; original: LocalReadBinding } | { kind: "claim" },
) {
  const slot = Object.freeze({ ...reservation });
  const pin = registration(route);
  if (!pin || typeof key !== "string" || !uuid.test(key)) return null;
  const pending = await lockPendingLocalRead(db, slot, authority, actor);
  if (!pending) return null;
  const live = await currentLocalReadBinding(db, slot);
  if (
    !live ||
    live.machineId !== pin.machineId ||
    live.epoch !== pin.epoch ||
    live.ceilingRevision !== pin.consentRevision ||
    live.placementId !== pin.ready.placementId ||
    live.digest !== pin.ready.digest ||
    (slot.method === "readLocalGoal" && live.agent !== "codex") ||
    (action.kind === "issue" && !isDeepStrictEqual(action.original, live))
  )
    return null;

  // Fingerprint both independently resolved snapshots, including the original
  // owner session stamp. Neither the nonce nor the launch data is journaled.
  const digest = createHash("sha256")
    .update(canonicalJson(["local-read-handoff-v1", key, slot, live, pin]))
    .digest("hex");
  const update = db
    .updateTable("conversation_local_read_slots")
    .where("org_id", "=", slot.orgId)
    .where(pending);
  const write =
    action.kind === "issue"
      ? update.where("permit_digest", "is", null).set({ permit_digest: digest })
      : update.where("permit_digest", "=", digest).set({ permit_digest: "spent" });
  const row = await write.returning("request_id").executeTakeFirst();
  return row ? live : null;
}

/** Issue once under the original interactive owner. Commit before sending
 * the opaque key over the private hop. Never retry a lost handoff. */
export async function issueLocalReadPermit(
  host: Host,
  slot: LocalReadSlot,
  original: LocalReadBinding,
  route: LocalReadRoute,
): Promise<string | null> {
  const key = randomUUID();
  return (await handoff(host, slot, route, key, { kind: "issue", original })) ? key : null;
}

/** Claim on the authenticated gateway in a new transaction. Only after commit
 * may the holder try one read on the captured socket. The live lease, serving
 * grant, deadlines and repeated authority checks remain mandatory. */
export function claimLocalReadPermit(
  host: Host,
  slot: LocalReadSlot,
  route: LocalReadRoute,
  key: string,
): Promise<LocalReadBinding | null> {
  return handoff(host, slot, route, key, { kind: "claim" });
}
