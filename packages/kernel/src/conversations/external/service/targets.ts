import {
  type ConversationTarget,
  type ConversationTargetInfo,
  type LocalizedName,
  localAgentModePolicy,
  type TargetOption,
} from "@capybara-hq/plugin-sdk";
import { agentServiceStates, type HostState } from "../../../device-access/host-services/state.js";
import type { ConversationDevices } from "../../../devices/conversation-devices.js";
import { serverAllows } from "../../../devices/owner-consent.js";
import type { DialInRelay } from "../../../dial-in/relay.js";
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
      serviceState?: HostState;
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
  states: ReadonlyMap<string, HostState>,
  icon: NamedIcon | null = null,
): ConversationTargetItem["target"] {
  return {
    ...target,
    icon,
    devices: target.devices.map((device) => {
      if (!device.modes.some((option) => option.launch)) return device;
      const serviceState = states.get(device.deviceId);
      const busy = serviceState === "restarting";
      const canSwitch = serviceState ? serviceState === "not_started" : device.ready !== false;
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
            canSwitch,
            restarts: true,
          },
        };
      });
      return {
        ...device,
        restarting: busy,
        ...(serviceState && { serviceState, ready: false }),
        modes,
      };
    }),
  };
}

export interface TargetListDeps {
  relay: Pick<DialInRelay, "online">;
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
        const states = await findServiceStates(deps.db, orgId, accountId, p.extension, targets);
        for (const [id, state] of states)
          if (state === "retiring" && !(await deps.relay.online(id)))
            states.set(id, "retiring_offline");
        return { p, targets, states };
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
      states: l.states,
    }));
  });
  const icons = await deps.targetIcons.resolve(
    orgId,
    accountId,
    rows.map((x) => ({ extension: x.extension, iconKey: x.target.icon })),
  );
  return rows.map(({ target, states, ...rest }, i) => ({
    ...rest,
    target: projectTargetModes(target, states, icons[i] ?? null),
  }));
}

async function findServiceStates(
  db: KernelDb,
  orgId: string,
  accountId: string,
  extension: string,
  targets: ConversationTargetInfo[],
): Promise<Map<string, HostState>> {
  const hasLaunchModes = targets.some((target) =>
    target.devices.some((device) => device.modes.some((option) => option.launch)),
  );
  if (!hasLaunchModes) return new Map();
  const states = await agentServiceStates(db.db, orgId, accountId, extension);
  if (extension === "local-agents") {
    const ids = new Set(targets.flatMap((t) => t.devices.map((d) => d.deviceId)));
    for (const deviceId of ids) {
      const state = states.get(deviceId);
      if (
        (!state ||
          state === "not_started" ||
          state === "pending" ||
          state === "stop_unconfirmed") &&
        !(await serverAllows(db.db, { orgId, accountId, deviceId }, "hostServices"))
      )
        states.set(deviceId, "unauthorized");
    }
  }
  return states;
}

/**
 * The device a new external conversation binds to: always one the target lists. A chosen one
 * must be listed; without a choice, the person's existing default device when the target lists
 * it, else the target's first listed device that is not `ready: false` (checked for the person as
 * a choice would be). None -> `conversation.target_device`. Never makes a device: a default device
 * is not created as a side effect of choosing a target.
 */
export async function resolveTargetDevice(
  devices: Pick<ConversationDevices, "forNew" | "existingDefault">,
  orgId: string,
  accountId: string,
  target: ConversationTargetInfo,
  chosen: string | null | undefined,
  local = false,
): Promise<string> {
  const listed = (id: string | null) => target.devices.some((d) => d.deviceId === id);
  if (chosen !== undefined) {
    const offered = target.devices.find((d) => d.deviceId === chosen);
    if (chosen && offered && (local || offered.ready !== false)) return chosen;
    if (offered?.ready === false) throw targetDevice("the selected computer is not ready");
    throw targetDevice("the target is not added on that device");
  }
  const fallback = await devices.existingDefault(orgId, accountId);
  if (fallback !== null && listed(fallback)) {
    const usable = await devices.forNew(orgId, accountId, { deviceId: fallback });
    if (usable !== null) return usable;
  }
  const ready = target.devices.find((d) => d.ready !== false);
  if (!ready)
    throw targetDevice("the target is not ready on any of your devices; add it on one first");
  const id = await devices.forNew(orgId, accountId, { deviceId: ready.deviceId });
  if (id === null) throw targetDevice("the target's device cannot be used");
  return id;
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
