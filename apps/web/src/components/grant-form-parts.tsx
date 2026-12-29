"use client";

import {
  Checkbox,
  Disclosure,
  Field,
  Input,
  Select,
  Stack,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { Device } from "../lib/devices";
import {
  enrollment,
  type Grant,
  type GrantInput,
  hasOldWork,
  type Scope,
  type Target,
} from "../lib/query/owner";

type MachineData = Parameters<typeof enrollment>[0];

export function resolveGrantCapabilities(
  deviceData: { device: Device } | undefined,
  deviceSuccess: boolean,
  m: MachineData | undefined,
) {
  const binding = m && enrollment(m);
  const declarations =
    deviceSuccess && deviceData?.device.available ? deviceData.device.provider?.declarations : null;
  const declared = declarations?.outsideSandbox === true;
  const allowed = Boolean(declared && m?.ceiling?.outsideSandbox);
  // When declarations are unknown (device unread, unavailable or null declarations), keep existing
  // hosts/services and let the server decide; only drop when declarations or ceiling explicitly
  // forbid them. Adding host services still requires a truthy ceiling.hostServices.
  const privateHostsAllowed = declarations?.privateHosts !== false;
  const hostServicesAllowed =
    Boolean(m?.ceiling?.hostServices) && declarations?.hostServices !== false;
  const keepHostServices =
    (m?.ceiling ? m.ceiling.hostServices : true) && declarations?.hostServices !== false;
  const outsideDisallowed =
    m?.ceiling?.outsideSandbox === false || declarations?.outsideSandbox === false;
  const consent = m?.consents.find((c) => c.kind === "outsideSandbox");
  const outsideConsent: NonNullable<GrantInput["outsideConsent"]> =
    consent?.revokedAt === null
      ? { enabled: true, revision: consent.revision }
      : { enabled: false, revision: consent?.revision ?? 0, enable: true };
  return {
    binding,
    declared,
    allowed,
    privateHostsAllowed,
    hostServicesAllowed,
    keepHostServices,
    outsideDisallowed,
    outsideConsent,
    oldWork: hasOldWork(m),
  };
}

export function findLatestDelegation(
  delegations: Grant[] | undefined,
  target: Target | null,
): Grant | undefined {
  if (!target) return undefined;
  return delegations?.find((g) =>
    "taskId" in target ? g.taskId === target.taskId : g.conversationId === target.conversationId,
  );
}

export function isGrantFormValid(args: {
  snapshot: string | undefined;
  stale: boolean;
  stopPending: boolean;
  target: Target | null;
  machineError: boolean;
  machinePending: boolean;
  outside: boolean;
  allowed: boolean;
  host: string;
  privateHostsAllowed: boolean;
  local: boolean;
  keepLocal: boolean;
  hostServicesAllowed: boolean;
}): boolean {
  const taskRevisionReady =
    !args.target || !("taskId" in args.target) || args.target.expectedTaskRevision > 0;
  return Boolean(
    args.snapshot &&
      !args.stale &&
      !args.stopPending &&
      taskRevisionReady &&
      !args.machineError &&
      !args.machinePending &&
      (!args.outside || args.allowed) &&
      (!args.host.trim() || args.privateHostsAllowed) &&
      (!args.local || (!args.keepLocal && args.hostServicesAllowed)),
  );
}

export const LOCAL_AGENT_MODES = {
  claude: ["manual", "acceptEdits", "auto", "plan", "bypassPermissions"],
  codex: ["read-only", "default", "untrusted", "full-access"],
  agy: ["default", "accept-edits", "auto", "plan", "yolo"],
} as const;

export type LocalAgentKey = keyof typeof LOCAL_AGENT_MODES;

export const defaultWorkspace = (deviceId: string) => `~/.capybara/workspace/${deviceId}`;

export function buildGrantScope(args: {
  keptServices: string[];
  current: Grant | undefined;
  keptDirectories: string[];
  keptHosts: string[];
  outside: boolean;
  directory: string;
  host: string;
  privateHostsAllowed: boolean;
  hostServicesAllowed: boolean;
  local: boolean;
  agent: LocalAgentKey;
  mode: string;
  root: string;
}): Scope {
  const services = [...args.keptServices];
  const scope: Scope = {
    kinds: [],
    services,
    serviceScopes: Object.fromEntries(
      services.map((key) => [key, args.current?.scope.serviceScopes[key]]),
    ),
    directories: [...args.keptDirectories],
    hosts: [...args.keptHosts],
  };
  if (args.outside) scope.kinds.push("outside-sandbox");
  const trimmedDir = args.directory.trim();
  if (trimmedDir && !scope.directories.includes(trimmedDir)) scope.directories.push(trimmedDir);
  const trimmedHost = args.host.trim();
  if (args.privateHostsAllowed && trimmedHost && !scope.hosts.includes(trimmedHost)) {
    scope.hosts.push(trimmedHost);
  }
  if (scope.directories.length) scope.kinds.push("directory");
  if (scope.hosts.length) scope.kinds.push("private-host");
  if ((args.hostServicesAllowed && args.local) || services.length) scope.kinds.push("host-service");
  if (args.hostServicesAllowed && args.local) {
    scope.services.push("local-agents.agents");
    scope.serviceScopes["local-agents.agents"] = {
      initiators: ["agent"],
      agents: [args.agent],
      modes: [args.mode],
      roots: [args.root],
    };
  }
  return scope;
}

export function listRemovableItems(
  current: Grant | undefined,
  privateHostsAllowed: boolean,
  keepHostServices: boolean,
  serviceName: (key: string) => string,
) {
  if (!current) return [];
  return (["directories", "hosts", "services"] as const).flatMap((group) => {
    if (group === "hosts" && !privateHostsAllowed) return [];
    if (group === "services" && !keepHostServices) return [];
    return current.scope[group].map((value) => ({
      key: `${group}:${value}`,
      label: group === "services" ? serviceName(value) : value,
    }));
  });
}

export function listDroppedItems(
  current: Grant | undefined,
  privateHostsAllowed: boolean,
  keepHostServices: boolean,
  outsideDisallowed: boolean,
  serviceName: (key: string) => string,
  outsideLabel: string,
): string[] {
  if (!current) return [];
  return [
    ...(!privateHostsAllowed ? current.scope.hosts : []),
    ...(!keepHostServices ? current.scope.services.map(serviceName) : []),
    ...(current.scope.kinds.includes("outside-sandbox") && outsideDisallowed ? [outsideLabel] : []),
  ];
}

export function GrantFormDetails({
  directory,
  onDirectory,
  host,
  onHost,
  privateHostsAllowed,
  outside,
  onOutside,
  allowed,
  devicePending,
  declared,
  local,
  onLocal,
  hostServicesAllowed,
  keepLocal,
  agent,
  onAgent,
  mode,
  onMode,
  customRoot,
  onCustomRoot,
}: {
  directory: string;
  onDirectory(v: string): void;
  host: string;
  onHost(v: string): void;
  privateHostsAllowed: boolean;
  outside: boolean;
  onOutside(v: boolean): void;
  allowed: boolean;
  devicePending: boolean;
  declared: boolean;
  local: boolean;
  onLocal(v: boolean): void;
  hostServicesAllowed: boolean;
  keepLocal: boolean;
  agent: LocalAgentKey;
  onAgent(v: LocalAgentKey): void;
  mode: string;
  onMode(v: string): void;
  customRoot: string;
  onCustomRoot(v: string): void;
}) {
  const t = useTranslations("owner");
  return (
    <Disclosure summary={t("details")}>
      <Stack gap={8}>
        <Field label={t("directory")}>
          <Input value={directory} onChange={(e) => onDirectory(e.target.value)} />
        </Field>
        <Field label={t("host")}>
          <Input
            value={host}
            disabled={!privateHostsAllowed}
            onChange={(e) => onHost(e.target.value)}
          />
        </Field>
        <Checkbox
          label={t("outsideSandbox")}
          checked={outside}
          disabled={!allowed && !outside}
          onChange={onOutside}
        />
        {!allowed && !devicePending && (
          <Text variant="prose">{t(declared ? "blocked" : "unavailable")}</Text>
        )}
        <Checkbox
          label={t("local")}
          checked={local}
          disabled={!hostServicesAllowed || keepLocal}
          onChange={onLocal}
        />
        {local && (
          <>
            <Field label={t("agent")}>
              <Select
                value={agent}
                options={Object.keys(LOCAL_AGENT_MODES).map((value) => ({ value, label: value }))}
                onChange={(e) => {
                  const next = e.target.value as LocalAgentKey;
                  onAgent(next);
                  onMode(LOCAL_AGENT_MODES[next][0] ?? "");
                }}
              />
            </Field>
            <Field label={t("mode")}>
              <Select
                value={mode}
                options={LOCAL_AGENT_MODES[agent].map((value) => ({ value, label: value }))}
                onChange={(e) => onMode(e.target.value)}
              />
            </Field>
            <Field label={t("root")}>
              <Input
                value={customRoot}
                placeholder={t("defaultWorkspace")}
                onChange={(e) => onCustomRoot(e.target.value)}
              />
            </Field>
            <Text variant="prose" tone="warn">
              {t("yolo")}
            </Text>
          </>
        )}
      </Stack>
    </Disclosure>
  );
}

export function GrantFormBody({
  inline,
  id,
  name,
  targetTitle,
  latestTargetTitle,
  task,
  oldWork,
  retirementUnsupported,
  unsupported,
  stale,
  stopPending,
  currentSummary,
  removable,
  removed,
  onToggleRemoved,
  dropped,
  addedSummary,
  showEnableOutside,
  details,
  machinePending,
  unknownDevice,
}: {
  inline: boolean;
  id: string;
  name: string;
  targetTitle: string | null | undefined;
  latestTargetTitle: string | null | undefined;
  task: boolean;
  oldWork: boolean;
  retirementUnsupported: boolean;
  unsupported: string;
  stale: boolean;
  stopPending: boolean;
  currentSummary: ReactNode;
  removable: { key: string; label: string }[];
  removed: string[];
  onToggleRemoved(key: string, checked: boolean): void;
  dropped: string[];
  addedSummary: string[];
  showEnableOutside: boolean;
  details: ReactNode;
  machinePending: boolean;
  unknownDevice: boolean;
}) {
  const t = useTranslations("owner");
  return (
    <Stack gap={12}>
      {!inline && (
        <>
          <Text>
            {name.trim() && name !== id ? t("identity", { device: name }) : t("personalDevice")}
          </Text>
          <Text variant="prose">
            {targetTitle?.trim() || latestTargetTitle?.trim() || t(task ? "task" : "conversation")}
          </Text>
          {task && <Text variant="prose">{t("unattended")}</Text>}
        </>
      )}
      {oldWork && <Text tone="warn">{retirementUnsupported ? unsupported : t("pendingStop")}</Text>}
      {stale && <Text tone="warn">{t("stale")}</Text>}
      {!inline && <Text variant="prose">{t("excluded")}</Text>}
      {!inline && <Text variant="prose">{t("withdrawHint")}</Text>}
      {stopPending && <Text tone="warn">{t("stopping")}</Text>}
      {(currentSummary !== null || removable.length > 0) && (
        <Stack gap={4}>
          <Text tone="warn">{t("replace")}</Text>
          {currentSummary}
          {removable.map(({ key, label }) => (
            <Checkbox
              key={key}
              label={t("include", { value: label })}
              checked={!removed.includes(key)}
              onChange={(checked) => onToggleRemoved(key, checked)}
            />
          ))}
        </Stack>
      )}
      {dropped.length > 0 && (
        <Text variant="prose" tone="warn">
          {t("droppedCeiling", { items: dropped.join(", ") })}
        </Text>
      )}
      {addedSummary.length > 0 && (
        <Text variant="prose" tone="warn">
          {addedSummary.join(" · ")}
        </Text>
      )}
      {showEnableOutside && (
        <Text variant="prose" tone="warn">
          {t("enableOutsideDevice")}
        </Text>
      )}
      {details}
      {machinePending && !oldWork && <Text tone="warn">{t("pending")}</Text>}
      {unknownDevice && <Text tone="warn">{t("unknown")}</Text>}
      {!inline && <TextLink href={`/devices/${encodeURIComponent(id)}`}>{t("manage")}</TextLink>}
    </Stack>
  );
}
