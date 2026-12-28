import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import type { ExtensionDisplayNames } from "../../extensions/display-name.js";
import type { UserPrincipal } from "../../identity/principal.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { authorizeOrgAction } from "../../orgs/org.guard.js";
import type { DialInHandlers } from "../handlers.js";
import type { DialInProviderChoice, Review } from "./protocol.js";
import { lookupCode, storeReview } from "./redis-state.js";

export interface ProviderChoiceDeps {
  db: KernelDb;
  redis: Redis;
  dialIn: Pick<DialInHandlers, "onInOrg">;
  displayNames: Pick<ExtensionDisplayNames, "many">;
}

/**
 * The dial-in providers a pending code may choose in `orgId` (the person may use agents there,
 * `agents.use`): the ones on in the org whose protocol is the program's
 * ({@link DialInHandlers.onInOrg}), each with the person's own live devices of it there.
 */
export async function listDialInProviders(
  deps: ProviderChoiceDeps,
  principal: UserPrincipal,
  input: { orgId: string; userCode: string },
): Promise<{ providers: DialInProviderChoice[]; requiredProtocol?: string }> {
  await authorizeOrgAction(deps.db.db, principal, input.orgId, "agents.use");
  // a code is reviewed only through a web session (the selection is bound to its session)
  if (principal.via !== "session") return { providers: [] };
  const { info, hash } = await lookupCode(deps.redis, input.userCode, "pending");
  const available = await deps.dialIn.onInOrg(input.orgId);
  const served = available.filter((p) => p.protocol === info.machine.protocol);
  if (served.length === 0) {
    const local = available.find((p) => p.protocol.startsWith("capybara-device/"));
    return local && info.machine.protocol.startsWith("capybara-device/")
      ? { providers: [], requiredProtocol: local.protocol.slice("capybara-device/".length) }
      : { providers: [] };
  }
  const plugins = served.map((p) => p.plugin);
  const local = info.machine.protocol === DEVICE_DIAL_IN_PROTOCOL;
  const [names, found] = await Promise.all([
    deps.displayNames.many(plugins),
    deps.db
      .selectFrom("devices")
      .select(["id", "name", "provider"])
      .where("org_id", "=", input.orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", principal.account.id)
      .where("provider", "in", plugins)
      .where("deleted_at", "is", null)
      .orderBy("created_at")
      .orderBy("id")
      .execute(),
  ]);
  // An existing local device with an active machine A is offered only to a deferred code, with
  // A and a reference to this exact snapshot: the original computer finishes the replacement.
  // One without an active machine has nothing to replace: any code may attach to it directly,
  // unless a replacement decision for it is still pending.
  const rows: ((typeof found)[number] & {
    machineId?: string;
    selection?: string;
    attach?: true;
  })[] = [];
  const ids = found.length ? found.map((r) => r.id) : [""];
  const [actives, pendingDecisions] = local
    ? await Promise.all([
        deps.db
          .selectFrom("device_machines")
          .select(["id", "device_id", "account_id"])
          .where("org_id", "=", input.orgId)
          .where("device_id", "in", ids)
          .where("revoked_at", "is", null)
          .execute(),
        deps.db
          .selectFrom("device_relogin")
          .select("device_id")
          .where("org_id", "=", input.orgId)
          .where("device_id", "in", ids)
          .where("outcome", "=", "pending")
          .where("expires_at", ">", sql<Date>`clock_timestamp()`)
          .execute(),
      ])
    : [[], []];
  for (const row of found) {
    if (!local) {
      rows.push(row);
      continue;
    }
    const active = actives.find((m) => m.device_id === row.id);
    if (!active) {
      if (!pendingDecisions.some((d) => d.device_id === row.id))
        rows.push({ ...row, attach: true });
      continue;
    }
    // A plain code (an older program) cannot stage and finish a replacement.
    if (!info.deferred || active.account_id !== principal.account.id) continue;
    const review: Review = {
      codeHash: hash,
      accountId: principal.account.id,
      sessionId: principal.sessionId,
      orgId: input.orgId,
      provider: row.provider as string,
      deviceId: row.id,
      machineId: active.id,
    };
    rows.push({
      ...row,
      machineId: active.id,
      selection: await storeReview(deps.redis, review, info),
    });
  }
  return {
    providers: served
      .map(({ plugin, canCreate }) => ({
        plugin,
        displayName: names.get(plugin) ?? { en: plugin, zh: plugin },
        devices: rows
          .filter((r) => r.provider === plugin)
          .map((r) => ({
            id: r.id,
            name: r.name ?? "",
            ...(r.machineId !== undefined && { machineId: r.machineId }),
            ...(r.selection !== undefined && { selection: r.selection }),
            ...(r.attach && { attach: true as const }),
          })),
        ...(!canCreate && { canCreate: false as const }),
      }))
      .filter(({ canCreate, devices }) => canCreate !== false || devices.length > 0),
  };
}
