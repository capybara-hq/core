import {
  type ConversationTarget,
  type ConversationTargetInfo,
  type LocalizedName,
  localAgentModePolicy,
  type TargetOption,
} from "@capybara-hq/plugin-sdk";
import type { CapabilityAvailability } from "../../../extensions/capability-availability.js";
import type { ExtensionDisplayNames } from "../../../extensions/display-name.js";
import type { NamedIcon } from "../../../extensions/plugin-icons.js";
import type { ExtensionPointDefaults } from "../../../extensions/point-defaults.js";
import type { KernelConfigService } from "../../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { KernelLogger } from "../../../log.js";
import type { DeviceCallAuthority } from "../../../sandbox/device-call-authority.js";
import { TARGET_POINT } from "../external-calls.js";
import type { TargetIcons } from "../target-icons.js";
import {
  callTargetProvider,
  errMsg,
  targetDevice,
  targetUnavailable,
  validTargets,
} from "./shared.js";

/** One target the new conversation page lists (`GET …/conversation-targets`). */
export interface ConversationTargetItem {
  /** The extension that provides it. */
  extension: string;
  /** The extension's name for people (its English display name, else its id). */
  label: string;
  /** The extension's display name, for `lib/extension-label.ts`; null when it has none. */
  displayName: LocalizedName | null;
  target: Omit<ConversationTargetInfo, "devices" | "icon"> & {
    icon: NamedIcon | null;
    devices: (Omit<ConversationTargetInfo["devices"][number], "modes"> & {
      restarting?: boolean;
      modes: (TargetOption & {
        policy?: {
          tier: ReturnType<typeof localAgentModePolicy>["tier"];
          requiresOwnerReview: boolean;
          canSwitch: boolean;
          restarts: boolean;
        };
      })[];
    })[];
  };
}

/** Only the kernel can advertise a managed switch. Admission checks the actual choice again. */
export function projectTargetModes(
  target: ConversationTargetInfo,
  restarting: ReadonlySet<string>,
  icon: NamedIcon | null = null,
): ConversationTargetItem["target"] {
  return {
    ...target,
    icon,
    devices: target.devices.map((device) => {
      if (!device.modes.some((option) => option.launch)) return device;
      const busy = restarting.has(device.deviceId);
      const modes = device.modes.map((option) => {
        const launch = option.launch;
        if (!launch) return option;
        const { tier, requiresOwnerReview } = localAgentModePolicy(
          launch.agent,
          "person",
          launch.mode,
        );
        // confirmMode ends the previous work tree before the next send starts a new one.
        return {
          ...option,
          policy: {
            tier,
            requiresOwnerReview,
            canSwitch: device.ready !== false && !busy,
            restarts: true,
          },
        };
      });
      return { ...device, restarting: busy, modes };
    }),
  };
}

export interface TargetListDeps {
  db: KernelDb;
  points: Pick<ExtensionPointDefaults, "providersFor">;
  availability: Pick<CapabilityAvailability, "platformAllows">;
  displayNames: Pick<ExtensionDisplayNames, "many">;
  targetIcons: Pick<TargetIcons, "resolve">;
  config: KernelConfigService;
  log: KernelLogger;
}

/**
 * The targets `accountId` can start an external conversation with: every provider serving the
 * point in the org, asked within `tools.timeoutMs`; a provider that fails, times out or answers
 * nothing usable is left out (logged), a target that does not parse too.
 */
export async function listTargetsForAccount(
  deps: TargetListDeps,
  orgId: string,
  accountId: string,
  authority: DeviceCallAuthority,
): Promise<ConversationTargetItem[]> {
  const { providers: serving } = await deps.points.providersFor<ConversationTarget>(
    orgId,
    TARGET_POINT,
  );
  const allowed = await Promise.all(
    serving.map((p) => deps.availability.platformAllows(TARGET_POINT, p.extension)),
  );
  const providers = serving.filter((_, index) => allowed[index]);
  const names = await deps.displayNames.many(providers.map((p) => p.extension));
  const timeoutMs = deps.config.get().tools.timeoutMs;
  const lists = await Promise.all(
    providers.map(async (p) => {
      try {
        const raw = await callTargetProvider(
          p,
          { orgId, accountId, authority },
          (a) => p.impl.targets(a),
          timeoutMs,
        );
        const targets = validTargets(deps.log, p.extension, raw);
        const restarting = await findRestartingDevices(
          deps.db,
          orgId,
          accountId,
          p.extension,
          targets,
        );
        return { p, targets, restarting };
      } catch (err) {
        deps.log.warn("conversation target provider left out of the list", {
          orgId,
          plugin: p.extension,
          err: errMsg(err),
        });
        return null;
      }
    }),
  );
  const rows = lists.flatMap((l) => {
    if (l === null) return [];
    const displayName = names.get(l.p.extension) ?? null;
    return l.targets.map((target) => ({
      extension: l.p.extension,
      label: displayName?.en || l.p.extension,
      displayName,
      target,
      restarting: l.restarting,
    }));
  });
  const icons = await deps.targetIcons.resolve(
    orgId,
    accountId,
    rows.map((x) => ({ extension: x.extension, iconKey: x.target.icon })),
  );
  return rows.map(({ target, restarting, ...rest }, i) => ({
    ...rest,
    target: projectTargetModes(target, restarting, icons[i] ?? null),
  }));
}

async function findRestartingDevices(
  db: KernelDb,
  orgId: string,
  accountId: string,
  extension: string,
  targets: ConversationTargetInfo[],
): Promise<Set<string>> {
  const hasLaunchModes = targets.some((target) =>
    target.devices.some((device) => device.modes.some((option) => option.launch)),
  );
  if (!hasLaunchModes) return new Set();
  const placements = await db
    .selectFrom("device_service_placements")
    .select(["device_id", "status", "generation"])
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("extension", "=", extension)
    .where("service", "=", "agents")
    .execute();
  return new Set(
    placements
      .filter(
        (r) =>
          r.status !== "ready" &&
          r.status !== "stopped" &&
          (r.status !== "installing" || r.generation > 1),
      )
      .map((r) => r.device_id),
  );
}

/** The target must still offer the exact computer the person chose. */
export function resolveTargetDevice(
  target: ConversationTargetInfo,
  chosen: string | null | undefined,
): string {
  const offered = target.devices.find((d) => d.deviceId === chosen);
  if (!chosen || !offered || offered.ready === false)
    throw targetDevice("select a ready computer listed by this target");
  return chosen;
}

export async function assertCanBind(
  availability: Pick<CapabilityAvailability, "platformAllows">,
  extension: string,
): Promise<void> {
  if (!(await availability.platformAllows(TARGET_POINT, extension))) {
    throw targetUnavailable(
      "the platform has paused its provider for new conversations. Ask a super admin to resume it",
    );
  }
}
