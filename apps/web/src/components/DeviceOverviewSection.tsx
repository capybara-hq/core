"use client";

import {
  FormSection,
  formatDateTime,
  ItemList,
  ItemListItem,
  KeyValue,
  Select,
  Stack,
  Subsection,
  Text,
  useTimeZone,
  useToast,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import {
  type Device,
  type DeviceKeepAwake,
  type DeviceMachine,
  type DeviceNetworkMode,
  type DeviceNetworkSetting,
  type DeviceProviderDeclarations,
  type DeviceSettingChange,
  deviceHasOwner,
  deviceText,
  setDeviceKeepAwake,
} from "../lib/devices";
import { labelLocale } from "../lib/extension-label";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { machineQuery } from "../lib/query/owner";
import { useErrorMessage } from "../lib/use-error-message";
import { DeviceApprovalsSection } from "./DeviceApprovalsSection";
import { FormError } from "./form-error";
import { OwnerSections } from "./OwnerSections";
import { Person } from "./Person";

/** Provider declarations remain available independently of runtime reports. */
export function DeviceOverviewSection({ orgId, device: e }: { orgId: string; device: Device }) {
  const t = useTranslations("devices");
  const lang = labelLocale(useLocale());
  const report = e.report;
  const declarations = e.provider?.declarations;
  const owner = deviceHasOwner(e);
  const awaitingFirstUse = !e.dialIn && e.instance === null && !e.filesLost;
  return (
    <>
      <OwnerSections orgId={orgId} device={e} />
      {(report !== null || e.available || declarations) && (
        <FormSection id="about" title={t("overview.about")}>
          <Stack gap={8}>
            <Text variant="prose" pre {...(report === null ? { tone: "muted" as const } : {})}>
              {report === null
                ? t(awaitingFirstUse ? "overview.notStarted" : "overview.noReport")
                : deviceText(report.description, lang)}
            </Text>
            {report !== null && report.limits.length > 0 && (
              <KeyValue
                wrap
                keyWidth="18ch"
                rows={report.limits.map((l) => ({
                  k: deviceText(l.label, lang),
                  v: deviceText(l.value, lang),
                }))}
              />
            )}
            {declarations && (
              <Capabilities
                orgId={orgId}
                deviceId={e.id}
                declarations={declarations}
                containment={e.machine?.containment}
              />
            )}
          </Stack>
        </FormSection>
      )}
      {owner && (
        <>
          <DeviceApprovalsSection orgId={orgId} device={e} />
          <KeepAwakeSection orgId={orgId} device={e} />
        </>
      )}
      {!owner && e.available && declarations?.owner === false && e.sandbox && (
        <NetworkEvidence sandbox={e.sandbox} />
      )}
      {e.sandbox && <RecentChanges recent={e.sandbox.recent} />}
      {!e.filesLost && (
        <FormSection id="files" title={t("files.title")}>
          <Text variant="prose" tone="muted">
            {t("detail.filesAndSuspendNote")}
          </Text>
        </FormSection>
      )}
    </>
  );
}

/** The §5.2 rules a device with an owner works under, in the rule table's words, by subject. */
const OWNER_RULES = {
  groupFiles: ["read", "writeProject", "writeFree", "extraDir", "protected"],
  groupNetwork: ["internet", "localhost", "private", "metadata"],
  groupPrograms: ["outside", "services"],
} as const;

function Capabilities({
  orgId,
  deviceId,
  declarations,
  containment,
}: {
  orgId: string;
  deviceId: string;
  declarations: DeviceProviderDeclarations;
  containment: DeviceMachine["containment"];
}) {
  const machine = useQuery({
    ...machineQuery(orgId, deviceId),
    enabled: declarations.owner,
    retry: false,
  });
  const enabled = (key: keyof DeviceProviderDeclarations) => {
    if (!declarations.owner || (key !== "outsideSandbox" && key !== "hostServices"))
      return declarations[key];
    return (
      declarations[key] &&
      machine.data?.ceiling?.[key] &&
      machine.data.consents.some((c) => c.kind === key && !c.revokedAt)
    );
  };
  const labels = useTranslations("devices");
  const t = useTranslations("devices.overview.rules");
  const dir = `~/.capybara/workspace/${deviceId}`;
  let isolation: string | null = null;
  if (containment === "cgroup") {
    isolation = t("cgroup");
  } else if (containment === "process-group") {
    isolation = t("processGroup");
  }
  const value = (r: string) => {
    if (r === "writeFree") return t("writeFreeValue", { dir });
    if (r === "services") return t("servicesValue");
    return t(`${r}Value` as "readValue");
  };
  return (
    <Subsection title={t("title")} {...(declarations.owner && { description: t("consent") })}>
      <Stack gap={8}>
        {declarations.owner && (
          <ItemList label={t("title")}>
            {Object.entries(OWNER_RULES).map(([group, rules]) => (
              <ItemListItem
                key={group}
                title={t(group as "groupFiles")}
                meta={
                  <>
                    {rules.map((r) => (
                      <span key={r}>{t("line", { rule: t(r), value: value(r) })}</span>
                    ))}
                    {group === "groupPrograms" && isolation && (
                      <span>{t("line", { rule: t("containment"), value: isolation })}</span>
                    )}
                  </>
                }
              >
                {group === "groupPrograms" && containment === "process-group" && (
                  <Text variant="prose" tone="warn">
                    {t("processGroupLimit")}
                  </Text>
                )}
              </ItemListItem>
            ))}
          </ItemList>
        )}
        <KeyValue
          wrap
          keyWidth="32ch"
          rows={(
            ["owner", "outsideSandbox", "privateHosts", "hostServices", "egressAllowlist"] as const
          )
            .filter((key) => !declarations.owner || key !== "egressAllowlist")
            .map((key) => ({
              k: labels(`declarations.${key}`),
              v: labels(enabled(key) ? "declarations.yes" : "declarations.no"),
            }))}
        />
      </Stack>
    </Subsection>
  );
}

const KEEP_AWAKE: readonly DeviceKeepAwake[] = ["off", "while-busy", "connected"];

/**
 * Keep awake (device model simplification §6.8), only on a device with an owner: when its computer
 * stops itself from sleeping, saved on pick and sent to the connected machine by the kernel.
 */
function KeepAwakeSection({ orgId, device: e }: { orgId: string; device: Device }) {
  const t = useTranslations("devices.keepAwake");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [error, setError] = useState<string>();
  const save = useAppMutation({
    fn: (next: DeviceKeepAwake) => setDeviceKeepAwake(orgId, e.id, next),
    invalidates: () => [keys.org(orgId).device(e.id), keys.org(orgId).devices()],
  });
  const value = e.keepAwake ?? "while-busy";
  return (
    <FormSection id="keep-awake" title={t("title")}>
      <Stack gap={8}>
        <Select
          aria-label={t("label")}
          value={value}
          disabled={save.isPending}
          options={KEEP_AWAKE.map((k) => ({ value: k, label: t(`options.${k}`) }))}
          onChange={(ev) => {
            const next = KEEP_AWAKE.find((k) => k === ev.target.value);
            if (next === undefined) return;
            setError(undefined);
            save.mutate(next, {
              onSuccess: () => toast.success(t("saved")),
              onError: (err) => setError(errorMessage(err)),
            });
          }}
        />
        {error !== undefined && <FormError message={error} />}
      </Stack>
    </FormSection>
  );
}

/** The server decides whether a change is pending, including equivalent wildcard lists. */
function NetworkEvidence({ sandbox }: { sandbox: NonNullable<Device["sandbox"]> }) {
  const t = useTranslations("devices.network");
  const show = (mode: "open" | "allowlist", hosts: string[]) => {
    if (mode === "open") return t("open");
    return hosts.length ? hosts.join(", ") : t("blocked");
  };
  const applied = sandbox.appliedNetwork;
  return (
    <FormSection id="network" title={t("title")} description={t("description")}>
      <Stack gap={8}>
        <KeyValue
          wrap
          keyWidth="18ch"
          rows={[
            { k: t("target"), v: show(sandbox.network, sandbox.hosts) },
            { k: t("applied"), v: applied ? show(applied.mode, applied.hosts) : t("unknown") },
          ]}
        />
        {sandbox.pendingNextUse && (
          <Text variant="small" tone="muted">
            {t("pendingNextUse")}
          </Text>
        )}
        {sandbox.pendingFilesReset && (
          <Text variant="small" tone="muted">
            {t("pendingFilesReset")}
          </Text>
        )}
      </Stack>
    </FormSection>
  );
}

/**
 * The device's recent network changes (kind `network`, newest first): from → to, when, by whom
 * and where it was decided (web, IM, an API token or an agent).
 */
function RecentChanges({ recent }: { recent: DeviceSettingChange[] }) {
  const t = useTranslations("devices.recent");
  const tn = useTranslations("devices.network");
  const zone = useTimeZone();
  const changes = recent.filter((c) => c.kind === "network");
  if (changes.length === 0) return null;
  const mode = (m: DeviceNetworkMode) => tn(m);
  const setting = (n: DeviceNetworkSetting) => {
    if (n.mode === null) return tn("follow");
    if (n.mode === "allowlist" && n.hosts.length > 0) {
      return t("withHosts", { value: mode(n.mode), hosts: n.hosts.join(", ") });
    }
    return mode(n.mode);
  };
  return (
    <FormSection id="recent" title={t("title")} flush>
      <ItemList label={t("title")} inset="flush">
        {changes.map((c, i) => {
          const network = c.network;
          return (
            <ItemListItem
              // biome-ignore lint/suspicious/noArrayIndexKey: the changes have no id; the list is positional
              key={`${c.at}:${i}`}
              title={t("change", {
                setting: tn("title"),
                from: setting(network.from),
                to: setting(network.to),
              })}
              meta={
                <>
                  {formatDateTime(c.at, "full", zone)}
                  {" · "}
                  {c.by === null ? t("unknownBy") : <Person person={c.by} size={16} />}
                  {" · "}
                  {t(`via.${c.via}`)}
                </>
              }
            />
          );
        })}
      </ItemList>
    </FormSection>
  );
}
