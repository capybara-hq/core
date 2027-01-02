import {
  type ConversationTargetInfo,
  localAgentModePolicy,
  type TargetOption,
} from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { type DeviceOwner, readEnrollment } from "../../devices/owner-consent.js";
import { ApiError } from "../../errors.js";
import { permissionScopeHash } from "../../sandbox/permission-facts.js";
import type { LocationRef } from "../conversation-locations.js";

/** A first message that starts an external conversation (`POST …/conversations/first-message`). */
export interface ExternalFirstMessage {
  devicePolicy?: "selected" | "auto" | "none";
  timeZone?: string;
  locationRef?: LocationRef;
  projectBinding?: string;
  confirmedLaunch?: { deviceId: string; agent: string; mode: string; root: string };
  extension: string;
  targetKey: string;
  deviceId?: string;
  project?: string;
  model?: string;
  effort?: string;
  mode?: string;
  text: string;
  clientMessageId: string;
  /** The sender's UI language: the language of the stored target label. */
  locale?: "zh" | "en";
}

/** A sidebar retry must repeat the original location and choices, even if the device is gone. */
export function externalRequestHash(req: ExternalFirstMessage) {
  return permissionScopeHash(req);
}

/**
 * The start options must be ones the target offers on the conversation's device (its
 * `models[].id`, `efforts`, `modes[].id`), else `conversation.target_fields`.
 */
export function assertOptionsFit(
  target: ConversationTargetInfo,
  deviceId: string,
  req: { model?: string | undefined; effort?: string | undefined; mode?: string | undefined },
): void {
  const offered = target.devices.find((d) => d.deviceId === deviceId);
  const wrong: { path: string[]; message: string }[] = [];
  const modelId = req.model ?? offered?.defaults.model;
  const model = offered?.models.find((m) => m.id === modelId);
  if (req.model !== undefined && !model)
    wrong.push({ path: ["model"], message: "not a model the target offers on the device" });
  if (req.effort !== undefined && !(model?.efforts ?? offered?.efforts)?.includes(req.effort))
    wrong.push({
      path: ["effort"],
      message: "not an effort the target offers for this model on the device",
    });
  if (req.mode !== undefined && !offered?.modes.some((m) => m.id === req.mode))
    wrong.push({ path: ["mode"], message: "not a mode the target offers on the device" });
  if (wrong.length > 0)
    throw new ApiError(
      "conversation.target_fields",
      `The local agent does not offer ${wrong.map((w) => w.path[0]).join(", ")} on the conversation's device; choose from the options it lists there`,
      wrong,
    );
}

/** Mirror the local admission check before discovery and under the device lock at commit. */
export async function checkLocalProject(
  db: KernelSchemaDb,
  who: Omit<DeviceOwner, "deviceId"> & { deviceId: string | null | undefined },
  req: ExternalFirstMessage,
  path: string | undefined,
) {
  if (req.extension !== "local-agents" || !req.project || !who.deviceId) return;
  const row = await db
    .selectFrom("device_projects as p")
    .innerJoin("devices as d", "d.id", "p.device_id")
    .select("p.path")
    .where("d.org_id", "=", who.orgId)
    .where("d.owner_account_id", "=", who.accountId)
    .where("d.owner_kind", "=", "personal")
    .where("d.deleted_at", "is", null)
    .where("p.device_id", "=", who.deviceId)
    .where("p.name", "=", req.project)
    .where("p.confirmed_at", "is not", null)
    .executeTakeFirst();
  if (!row || (path !== undefined && row.path !== path))
    throw new ApiError("conflict", "Review the selected project on the device before starting.");
}

export async function checkLocalLaunch(
  db: KernelSchemaDb,
  who: DeviceOwner,
  req: ExternalFirstMessage,
  root: string,
  option?: TargetOption,
): Promise<void> {
  const launch = option?.launch;
  if (req.extension === "local-agents") {
    if (
      !launch ||
      launch.agent !== req.targetKey ||
      launch.mode !== option?.id ||
      !(await readEnrollment(db, who))
    )
      throw new ApiError("forbidden", "Select an available local agent on your own device.");
    const confirmation = req.confirmedLaunch;
    if (
      localAgentModePolicy(launch.agent, "person", launch.mode).requiresOwnerReview &&
      (!confirmation ||
        confirmation.deviceId !== who.deviceId ||
        confirmation.agent !== launch.agent ||
        confirmation.mode !== launch.mode ||
        confirmation.root !== root)
    )
      throw new ApiError(
        "forbidden",
        "Confirm this local agent mode and starting directory first.",
      );
  }
}
