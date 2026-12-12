"use client";

import {
  Field,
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
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import {
  type Device,
  type DeviceKeepAwake,
  type DeviceNetworkMode,
  type DeviceNetworkSetting,
  type DeviceSettingChange,
  deviceHasOwner,
  deviceText,
  setDeviceKeepAwake,
} from "../lib/devices";
import { labelLocale } from "../lib/extension-label";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";
import { DeviceApprovalsSection, DeviceSigningSections } from "./DeviceApprovalsSection";
import { DeviceNetworkSection } from "./DeviceNetworkSection";
import { FormError } from "./form-error";
import { Person } from "./Person";

/**
 * Overview (device provider design §6.6), the same page for every provider: what the provider last
 * reported (its description line in the page language, its limits as read-only rows and, when it
 * gives one, its words on who changes them and how), then the recent network changes and the files
 * note. A device with an owner (device model simplification §6.8) adds what it may do in the §5.2
 * words, and shows its approvals and keep awake where a device without an owner has its network
 * setting. The sibling `FormSection` elements let the template pick the layout by count (spec
 * §5.3). The page puts the danger zone after them.
 */
export function DeviceOverviewSection({ orgId, device: e }: { orgId: string; device: Device }) {
  const t = useTranslations("devices");
  const lang = labelLocale(useLocale());
  const report = e.report;
  const owner = deviceHasOwner(e);
  const awaitingFirstUse = !e.dialIn && e.instance === null && !e.filesLost;
  return (
    <>
      {owner && <DeviceSigningSections orgId={orgId} device={e} />}
      {(report !== null || e.available || owner) && (
        <FormSection id="about" title={t("overview.about")}>
          <Stack gap={8}>
            <Text variant="prose" {...(report === null ? { tone: "muted" as const } : {})}>
              {report === null
                ? t(awaitingFirstUse ? "overview.notStarted" : "overview.noReport")
                : deviceText(report.description, lang)}
            </Text>
            {report !== null && report.limits.length > 0 && (
              <KeyValue
                keyWidth="14ch"
                rows={report.limits.map((l) => ({
                  k: deviceText(l.label, lang),
                  v: deviceText(l.value, lang),
                }))}
              />
            )}
            {report?.changeHint !== undefined && (
              <Text variant="prose" tone="muted">
                {deviceText(report.changeHint, lang)}
              </Text>
            )}
            {owner && <OwnerRules deviceId={e.id} services={e.hostServices?.state ?? null} />}
          </Stack>
        </FormSection>
      )}
      {owner ? (
        <>
          <DeviceApprovalsSection orgId={orgId} device={e} />
          <KeepAwakeSection orgId={orgId} device={e} />
        </>
      ) : (
        <DeviceNetworkSection orgId={orgId} device={e} />
      )}
      <RecentChanges recent={e.sandbox.recent} />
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

/** The host-services line for the computer's answer. */
const SERVICES = {
  on: "servicesOn",
  off: "servicesOff",
  never: "servicesNever",
  unknown: "servicesUnknown",
} as const;

/**
 * What a device with an owner may do (device model simplification §5.2, the owner column): one row
 * per subject with a line per rule (lines wrap, so a phone reads them whole), and who agreed to
 * them; the host-services line follows the computer's answer. Free mode writes the device
 * workspace `~/.capybara/workspace/<deviceId>`, which the machine creates.
 */
function OwnerRules({
  deviceId,
  services,
}: {
  deviceId: string;
  /** The computer's host-services answer (null: none reported yet). */
  services: "on" | "off" | "never" | null;
}) {
  const t = useTranslations("devices.overview.rules");
  const dir = `~/.capybara/workspace/${deviceId}`;
  const value = (r: string) =>
    r === "writeFree"
      ? t("writeFreeValue", { dir })
      : r === "services"
        ? t(SERVICES[services ?? "unknown"])
        : t(`${r}Value` as "readValue");
  return (
    <Subsection title={t("title")} description={t("consent")}>
      <ItemList label={t("title")}>
        {Object.entries(OWNER_RULES).map(([group, rules]) => (
          <ItemListItem
            key={group}
            title={t(group as "groupFiles")}
            meta={rules.map((r) => (
              <span key={r}>{t("line", { rule: t(r), value: value(r) })}</span>
            ))}
          />
        ))}
      </ItemList>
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
    <FormSection id="keep-awake" title={t("title")} description={t("description")}>
      <Stack gap={8}>
        <Field label={t("label")}>
          <Select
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
        </Field>
        {error !== undefined && <FormError message={error} />}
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
  const setting = (n: DeviceNetworkSetting) =>
    n.mode === null
      ? tn("follow")
      : n.mode === "allowlist" && n.hosts.length > 0
        ? t("withHosts", { value: mode(n.mode), hosts: n.hosts.join(", ") })
        : mode(n.mode);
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
