import { isDeepStrictEqual } from "node:util";
import { localAgentModeDigest, localAgentModePolicy } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { LocalOwner } from "../../../device-access/host-decisions.js";
import type { LaunchOptions } from "../../../device-access/local-launches.js";
import { readLocalSessionPlacement } from "../../../dial-in/observation-authority.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import { currentScope } from "../../../infra/database/org-scope.js";
import { currentStore } from "../../../infra/database/transaction-host.js";
import { assertAuthorityHeld } from "../../../sandbox/permission-authority-lock.js";
import {
  currentObservationBinding,
  type ObservationService,
} from "../local-observation-bindings.js";
import { launchContext } from "../local-processes.js";
import { currentLocalReadTurn } from "./local-read-turn.js";

type Launch = Pick<
  ObservationService,
  "machineId" | "epoch" | "instanceId" | "placementId" | "digest"
> &
  LaunchOptions & {
    treeId: string;
    bindingId: string;
    bindingRevision: number;
    modeId: string;
    modeRevision: number;
    hostConsentId: string;
    hostConsentRevision: number;
    serviceConsentId: string;
    serviceConsentRevision: number;
    agent: string;
    mode: string;
    root: string;
  };

async function lockedLaunch(db: KernelDb, who: LocalOwner) {
  // Hold the exact grants and binding through the caller's transaction. The
  // shared observation predicate also checks their scope and the stop ledger.
  const { rows } = await sql<Launch>`
    SELECT l.machine_id AS "machineId", l.epoch, l.instance_id AS "instanceId",
      l.placement_id AS "placementId", l.digest, l.tree_id AS "treeId",
      b.id AS "bindingId", b.revision AS "bindingRevision",
      l.mode_id AS "modeId", l.mode_revision AS "modeRevision",
      l.host_consent_id AS "hostConsentId", l.host_consent_revision AS "hostConsentRevision",
      l.service_consent_id AS "serviceConsentId", l.service_consent_revision AS "serviceConsentRevision",
      person.agent, person.mode, person.root,
      l.launch_options->>'model' AS model, l.launch_options->>'effort' AS effort
    FROM capybara.device_service_placements placement
    JOIN capybara.device_local_launches l ON l.org_id=placement.org_id
      AND l.device_id=placement.device_id AND l.placement_id=placement.placement_id
      AND placement.status='ready'
    JOIN capybara.device_owner_consents host ON host.org_id=l.org_id
      AND host.id=l.host_consent_id AND host.revision=l.host_consent_revision AND host.revoked_at IS NULL
    JOIN capybara.device_owner_consents svc ON svc.org_id=l.org_id
      AND svc.id=l.service_consent_id AND svc.revision=l.service_consent_revision AND svc.revoked_at IS NULL
    JOIN capybara.device_person_modes person ON person.org_id=l.org_id AND person.id=l.mode_id
      AND person.revision=l.mode_revision AND person.revoked_at IS NULL
    JOIN capybara.device_work_bindings b ON b.org_id=l.org_id AND b.id=l.binding_id
    ${launchContext}
    WHERE l.org_id=${who.orgId} AND l.account_id=${who.accountId}
      AND l.conversation_id=${who.conversationId} AND l.device_id=${who.deviceId}
      AND ${currentObservationBinding}
      AND NOT EXISTS (SELECT 1 FROM capybara.device_work_bindings other
        WHERE other.org_id=b.org_id AND other.conversation_id=b.conversation_id
          AND other.service=b.service AND other.id<>b.id AND other.status<>'stopped')
      AND l.launch_options IS NOT NULL
      AND coalesce(jsonb_typeof(c.external->'options'),'object')='object'
      AND (c.external#>'{options,model}' IS NULL OR
        c.external#>'{options,model}'=l.launch_options->'model' AND l.launch_options->>'model' IS NOT NULL)
      AND (c.external#>'{options,effort}' IS NULL OR
        c.external#>'{options,effort}'=l.launch_options->'effort' AND l.launch_options->>'effort' IS NOT NULL)
      AND octet_length(person.root)<=4096 AND (c.project_path IS NULL)=(c.project_name IS NULL)
    FOR SHARE OF placement, host, svc, person, b, l
  `.execute(db.db);
  return rows.length === 1 ? rows[0] : undefined;
}

/** Caller holds lockHostDevice, then the conversation lock in this org transaction.
 * A snapshot for the reservation only. Serving and live socket checks are separate. */
export async function currentLocalReadBinding(db: KernelDb, who: LocalOwner) {
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== who.orgId || currentStore()?.pool !== db.pool)
    return null;
  assertAuthorityHeld("device", who.deviceId);
  const launch = await lockedLaunch(db, who);
  if (!launch) return null;
  const { agent, mode, root, treeId, placementId } = launch;
  let modeDigest: string;
  try {
    if (localAgentModePolicy(agent, "person", mode).mode !== mode) return null;
    modeDigest = localAgentModeDigest(agent, mode);
  } catch {
    return null;
  }
  const turn = await currentLocalReadTurn(db, who, treeId, placementId);
  if (!turn) return null;
  const placement = await readLocalSessionPlacement(
    db,
    { ...who, machineId: launch.machineId },
    launch,
  );
  if (
    !placement ||
    placement.service.epoch !== launch.epoch ||
    placement.service.instanceId !== launch.instanceId
  )
    return null;
  return Object.freeze({
    ...placement.service,
    conversationId: who.conversationId,
    ...launch,
    ...turn,
    modeDigest,
    cwd: root,
    ceilingRevision: placement.ceilingRevision,
    grant: Object.freeze(placement.grant),
  });
}

export type LocalReadBinding = NonNullable<Awaited<ReturnType<typeof currentLocalReadBinding>>>;

/** Under the same locks in a fresh transaction, compare against the kernel's
 * original snapshot. This does not validate the owner slot or socket lease. */
export async function revalidateLocalReadBinding(
  db: KernelDb,
  who: LocalOwner,
  prior: LocalReadBinding,
): Promise<boolean> {
  const live = await currentLocalReadBinding(db, who);
  return live !== null && isDeepStrictEqual(live, prior);
}
