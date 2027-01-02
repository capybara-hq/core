import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { type DeviceOwner, readEnrollment, serverAllows } from "../../devices/owner-consent.js";

export function intentMismatch(
  current: string,
  dispatched: Date | null,
  intent: string | null | undefined,
) {
  return intent === undefined ? dispatched !== null : intent !== current;
}

export function clearedForReplacement(
  p: {
    placement_id: string;
    status: string;
    install_dispatched_at: Date | null;
    reservations: number;
  },
  intent:
    | {
        placement_id: string | null;
        digest: string | null;
        started_at: Date | null;
        stop_owed_at: Date | null;
      }
    | undefined,
  confirmed: boolean,
) {
  return (
    confirmed ||
    (p.install_dispatched_at === null &&
      !intentMismatch(p.placement_id, p.install_dispatched_at, intent?.placement_id) &&
      !intent?.digest &&
      !intent?.started_at &&
      !intent?.stop_owed_at &&
      (p.status !== "installing" || p.reservations === 0))
  );
}

export function isHostRotation(p: { status: string; rotation_from: string | null }) {
  return (
    p.status === "sealed" ||
    p.status === "retiring" ||
    p.status === "retired" ||
    (p.status === "installing" && p.rotation_from !== null)
  );
}

export async function localServiceState(
  db: KernelSchemaDb,
  w: DeviceOwner,
  state: HostState | undefined,
) {
  if (state && state !== "not_started") return state;
  if (!(await readEnrollment(db, w))) return undefined;
  return (await serverAllows(db, w, "hostServices")) ? state : "unauthorized";
}

export type HostState =
  | "retiring"
  | "retiring_offline"
  | "stop_unconfirmed"
  | "restarting"
  | "stopping"
  | "service_stopping"
  | "pending"
  | "not_started"
  | "unauthorized";

/** A generation survives an ordinary stop. Only a replacement carries rotation authority. */
export async function agentServiceStates(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  extension: string,
  deviceId?: string,
) {
  const rows = await db
    .selectFrom("device_service_placements as p")
    .leftJoin("device_host_services as h", (join) =>
      join
        .onRef("h.org_id", "=", "p.org_id")
        .onRef("h.device_id", "=", "p.device_id")
        .onRef("h.extension", "=", "p.extension")
        .onRef("h.service", "=", "p.service"),
    )
    .leftJoin("device_host_service_starts as s", (join) =>
      join
        .onRef("s.org_id", "=", "p.org_id")
        .onRef("s.device_id", "=", "p.device_id")
        .onRef("s.extension", "=", "p.extension")
        .onRef("s.service", "=", "p.service"),
    )
    .select([
      "p.device_id",
      "p.account_id",
      "p.reservations",
      "h.digest",
      "h.started_at",
      "p.status",
      "p.placement_id as current",
      "h.device_id as intent_device",
      "p.rotation_from",
      "p.install_dispatched_at",
      "h.stop_owed_at",
      "h.placement_id",
      sql<boolean>`p.next_spec ? 'recovery'`.as("recovering"),
      sql<boolean>`p.next_spec #>> '{recovery,stoppedPlacement}' = p.placement_id`.as("confirmed"),
      "s.state",
    ])
    .select((eb) =>
      eb
        .exists(
          eb
            .selectFrom("device_work_bindings as b")
            .select("b.id")
            .where("b.org_id", "=", orgId)
            .whereRef("b.device_id", "=", "p.device_id")
            .where("b.service", "=", `${extension}.agents`)
            .where("b.status", "=", "stopping"),
        )
        .as("stopping"),
    )
    .where("p.org_id", "=", orgId)
    .where((eb) =>
      eb.or([
        eb("p.account_id", "=", accountId),
        eb.and([
          sql<boolean>`p.next_spec ? 'recovery'`,
          eb.exists(
            eb
              .selectFrom("devices as d")
              .select("d.id")
              .where("d.org_id", "=", orgId)
              .whereRef("d.id", "=", "p.device_id")
              .where("d.owner_account_id", "=", accountId),
          ),
        ]),
      ]),
    )
    .where("p.extension", "=", extension)
    .where("p.service", "=", "agents")
    .$if(deviceId !== undefined, (q) => q.where("p.device_id", "=", deviceId as string))
    .execute();
  function recoveryState(row: (typeof rows)[number]) {
    if (row.account_id !== accountId) return "stop_unconfirmed";
    if (!row.recovering) return;
    if (row.status === "sealed" || row.status === "retiring") return "retiring";
    if (row.status === "retired" || row.status === "stopped")
      return clearedForReplacement(
        { ...row, placement_id: row.current },
        row.intent_device ? row : undefined,
        row.confirmed,
      )
        ? "not_started"
        : "stop_unconfirmed";
  }

  const states = new Map<string, HostState>();
  for (const row of rows) {
    const recovery = recoveryState(row);
    if (recovery) states.set(row.device_id, recovery);
    else if (isHostRotation(row)) states.set(row.device_id, "restarting");
    else if (row.stopping) states.set(row.device_id, "stopping");
    else if (row.stop_owed_at) states.set(row.device_id, "service_stopping");
    else if (
      extension === "local-agents" &&
      row.status === "installing" &&
      intentMismatch(
        row.current,
        row.install_dispatched_at,
        row.intent_device ? row.placement_id : undefined,
      )
    )
      states.set(row.device_id, "stop_unconfirmed");
    else if (
      row.status === "installing" &&
      (row.state === "waiting" ||
        row.state === "running" ||
        (row.install_dispatched_at && (extension === "local-agents" || row.state !== "denied")))
    )
      states.set(row.device_id, "pending");
    else if (row.status !== "ready") states.set(row.device_id, "not_started");
  }
  return states;
}
