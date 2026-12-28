"use client";
import { Button, Dialog, Disclosure, Stack, Text, useToast } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ApiClientError } from "../lib/api";
import type { Device } from "../lib/devices";
import { extensionLabel, labelLocale } from "../lib/extension-label";
import type { PermissionProfile } from "../lib/permissions";
import { orgExtensionsQuery } from "../lib/query/channels";
import { retryOnMountOf } from "../lib/query/client";
import { deviceQuery } from "../lib/query/devices";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import {
  activeGrant,
  delegationsQuery,
  type Grant,
  type GrantInput,
  issueConversationGrant,
  issueTaskGrant,
  machineQuery,
  revokeGrant,
  type Scope,
  type Target,
} from "../lib/query/owner";
import { permissionsQuery } from "../lib/query/permissions";
import { useErrorMessage } from "../lib/use-error-message";
import {
  buildGrantScope,
  defaultWorkspace,
  findLatestDelegation,
  GrantFormBody,
  GrantFormDetails,
  isGrantFormValid,
  type LocalAgentKey,
  listDroppedItems,
  listRemovableItems,
  resolveGrantCapabilities,
} from "./grant-form-parts";

export function useServiceName(orgId: string, enabled: boolean) {
  const locale = labelLocale(useLocale());
  const labels = orgExtensionsQuery(orgId);
  const extensions = useQuery({
    ...labels,
    enabled,
    retryOnMount: retryOnMountOf(labels.queryKey),
  });
  return (service: string) => {
    const ext = extensions.data?.extensions.find((e) => e.plugin === service.split(".")[0]);
    return extensionLabel({ name: service, displayName: ext?.displayName }, locale);
  };
}

export function GrantSummary({
  grant,
  orgId,
  deviceId,
}: {
  grant: Grant;
  orgId: string;
  deviceId: string;
}) {
  const serviceName = useServiceName(orgId, activeGrant(grant) && !!grant.scope.services.length);
  const t = useTranslations("owner");
  const s = grant.scope;
  const profile = useTranslations("chat.permission.profile");
  let headline = t("unavailable");
  if (grant.taskId) {
    headline = t("taskMode");
  } else if (grant.profile === "full-access") {
    headline = profile("fullAccess");
  } else if (grant.profile === "approve-for-me") {
    headline = profile("approveForMe");
  } else if (grant.profile === "request-approval") {
    headline = profile("requestApproval");
  }
  return (
    <Stack gap={4}>
      {grant.stopPending && <Text tone="warn">{t("stopping")}</Text>}
      {activeGrant(grant) && (
        <>
          <Text>{headline}</Text>
          <Text variant="small">
            {[
              t("baseline"),
              ...s.directories,
              ...s.hosts,
              ...(s.kinds.includes("outside-sandbox") ? [t("outsideSandbox")] : []),
              ...s.services.flatMap((key) => {
                const scope = s.serviceScopes[key];
                if (key !== "local-agents.agents" || !scope || typeof scope !== "object")
                  return [serviceName(key)];
                const fields = scope as Record<string, unknown>;
                return [
                  serviceName(key),
                  ...(["agent", "mode", "root"] as const).map((label) => {
                    const values = fields[`${label}s`];
                    const names = Array.isArray(values)
                      ? values.map((value) =>
                          label === "root" && value === defaultWorkspace(deviceId)
                            ? t("defaultWorkspace")
                            : value,
                        )
                      : [];
                    return [t(label), names.join(", ") || "—"].join(" · ");
                  }),
                ];
              }),
            ].join(" · ")}
          </Text>
        </>
      )}
    </Stack>
  );
}
type GrantFormProps = {
  orgId: string;
  id: string;
  name: string;
  targetTitle?: string | null | undefined;
  target: Target | null;
  /** Inline on the device page: no intro lines, no link back to the device. */
  inline?: boolean;
  confirm: (input: GrantInput) => void;
};

/**
 * The scope form for one grant: the fields (`body`) and the submit it owns. The task dialog and
 * the device page's inline editor draw the same form.
 */
function useGrantForm({
  orgId,
  id,
  name,
  target,
  targetTitle,
  inline = false,
  confirm,
}: GrantFormProps) {
  const t = useTranslations("owner");
  const task = Boolean(target && "taskId" in target);
  const device = useQuery({ ...deviceQuery(orgId, id), retry: false });
  const machine = useQuery({ ...machineQuery(orgId, id), retry: false });
  const grants = useQuery({ ...delegationsQuery(orgId, id), enabled: !!target, retry: false });
  const latest = findLatestDelegation(grants.data?.delegations, target);
  const m = machine.data;
  const {
    binding,
    declared,
    allowed,
    privateHostsAllowed,
    hostServicesAllowed,
    keepHostServices,
    outsideDisallowed,
    outsideConsent,
    oldWork,
  } = resolveGrantCapabilities(device.data, device.isSuccess, m);
  const snapshot =
    binding && !device.isPending && (!target || grants.isSuccess)
      ? JSON.stringify([
          orgId,
          id,
          target,
          binding,
          declared,
          privateHostsAllowed,
          hostServicesAllowed,
          m?.ceiling?.outsideSandbox,
          outsideConsent,
          latest?.id,
          latest?.revision,
          latest?.revokedAt,
        ])
      : undefined;
  const [reviewed, setReviewed] = useState(snapshot);
  if (!reviewed && snapshot) setReviewed(snapshot);
  const stale = reviewed !== snapshot;
  const current = activeGrant(latest) ? latest : undefined;
  const serviceName = useServiceName(orgId, !!current?.scope.services.length);
  const [removed, setRemoved] = useState<string[]>([]);
  const [outsideChoice, setOutside] = useState<boolean>();
  const outside = outsideChoice ?? current?.scope.kinds.includes("outside-sandbox") ?? false;
  const keep = (group: "directories" | "hosts" | "services") =>
    (current?.scope[group] ?? []).filter((value) => !removed.includes(`${group}:${value}`));
  const keptHosts = privateHostsAllowed ? keep("hosts") : [];
  const keptServices = keepHostServices ? keep("services") : [];
  const keepLocal = keptServices.includes("local-agents.agents");
  const removable = listRemovableItems(current, privateHostsAllowed, keepHostServices, serviceName);
  const dropped = listDroppedItems(
    current,
    privateHostsAllowed,
    keepHostServices,
    outsideDisallowed,
    serviceName,
    t("outsideSandbox"),
  );
  const [directory, setDirectory] = useState("");
  const [host, setHost] = useState("");
  const [agent, setAgent] = useState<LocalAgentKey>("claude");
  const [mode, setMode] = useState("manual");
  const [local, setLocal] = useState(false);
  const [customRoot, setCustomRoot] = useState("");
  const root = customRoot.trim() || defaultWorkspace(id);
  const unsupported = useTranslations("errors.device")("retirement_unsupported");
  const stopPending = Boolean(latest?.stopPending || oldWork);
  const valid = isGrantFormValid({
    snapshot,
    stale,
    stopPending,
    target,
    machineError: machine.isError,
    machinePending: Boolean(m?.pending),
    outside,
    allowed,
    host,
    privateHostsAllowed,
    local,
    keepLocal,
    hostServicesAllowed,
  });
  const submit = () => {
    if (!valid || !binding) return;
    const scope = buildGrantScope({
      keptServices,
      current,
      keptDirectories: keep("directories"),
      keptHosts,
      outside,
      directory,
      host,
      privateHostsAllowed,
      hostServicesAllowed,
      local,
      agent,
      mode,
      root,
    });
    confirm({
      ...binding,
      scope,
      expectedRevision: latest?.revision ?? 0,
      ...(outside && { outsideConsent }),
    });
  };
  const addedSummary = [
    directory.trim(),
    host.trim(),
    outside ? t("outsideSandbox") : "",
    local
      ? t("launchScopeShort", {
          agent,
          mode,
          root: root === defaultWorkspace(id) ? t("defaultWorkspace") : root,
        })
      : "",
  ].filter(Boolean);
  const unknownDevice =
    machine.isError || grants.isError || Boolean(m && !binding && !oldWork && !m.pending);
  const currentSummary =
    current && !inline ? <GrantSummary deviceId={id} orgId={orgId} grant={current} /> : null;
  const body = (
    <GrantFormBody
      inline={inline}
      id={id}
      name={name}
      targetTitle={targetTitle}
      latestTargetTitle={latest?.targetTitle}
      task={task}
      oldWork={oldWork}
      retirementUnsupported={Boolean(m?.retirementUnsupported)}
      unsupported={unsupported}
      stale={stale}
      stopPending={Boolean(latest?.stopPending)}
      currentSummary={currentSummary}
      removable={current ? removable : []}
      removed={removed}
      onToggleRemoved={(key, checked) =>
        setRemoved((old) => (checked ? old.filter((k) => k !== key) : [...old, key]))
      }
      dropped={dropped}
      addedSummary={addedSummary}
      showEnableOutside={outside && allowed && !outsideConsent.enabled}
      details={
        <GrantFormDetails
          directory={directory}
          onDirectory={setDirectory}
          host={host}
          onHost={setHost}
          privateHostsAllowed={privateHostsAllowed}
          outside={outside}
          onOutside={setOutside}
          allowed={allowed}
          devicePending={device.isPending}
          declared={declared}
          local={local}
          onLocal={setLocal}
          hostServicesAllowed={hostServicesAllowed}
          keepLocal={keepLocal}
          agent={agent}
          onAgent={setAgent}
          mode={mode}
          onMode={setMode}
          customRoot={customRoot}
          onCustomRoot={setCustomRoot}
        />
      }
      machinePending={Boolean(m?.pending)}
      unknownDevice={unknownDevice}
    />
  );
  return { valid, stopPending, submit, body };
}

/** A task's grant review (conversations switch modes without a dialog). */
export function GrantDialog({
  close,
  ...props
}: Omit<GrantFormProps, "inline"> & { close: () => void }) {
  const t = useTranslations("owner");
  const form = useGrantForm(props);
  return (
    <Dialog
      open
      title={t("review")}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t("cancel")}
          </Button>
          <Button variant="primary" disabled={!form.valid} onClick={form.submit}>
            {t("grant")}
          </Button>
        </>
      }
    >
      {form.body}
    </Dialog>
  );
}

/**
 * What an automatic mode covers, as one short line for the mode menu: the sandbox alone, or the
 * sandbox plus each extra (directories, hosts, outside-sandbox commands, services).
 */
export function scopeSummary(
  scope: Scope,
  serviceName: (key: string) => string,
  t: (key: "scopeSandbox" | "scopeExtra" | "outsideSandbox", v?: { items: string }) => string,
): string {
  const extras = [
    ...scope.directories,
    ...scope.hosts,
    ...(scope.kinds.includes("outside-sandbox") ? [t("outsideSandbox")] : []),
    ...scope.services.map(serviceName),
  ];
  // a kind with nothing listed for it (the sandbox alone is the empty scope) still counts as extra
  if (extras.length === 0) extras.push(...scope.kinds.filter((k) => k !== "outside-sandbox"));
  return extras.length === 0 ? t("scopeSandbox") : t("scopeExtra", { items: extras.join(", ") });
}

/**
 * The device page's inline editor for a conversation's active grant: add private destinations,
 * directories and host services, or remove some, without a dialog. Nothing is added unless the
 * owner types or ticks it here and confirms.
 */
export function ConversationGrantEditor({
  orgId,
  device,
  grant,
}: {
  orgId: string;
  device: Pick<Device, "id"> & { name?: string | null | undefined };
  grant: Grant & { conversationId: string; profile: PermissionProfile; profileRevision: number };
}) {
  const t = useTranslations("owner");
  const toast = useToast();
  const qc = useQueryClient();
  const message = useErrorMessage();
  const view = useQuery({
    ...permissionsQuery(orgId, grant.conversationId),
    retry: false,
  });
  // The effective mode, not the stored row: when the machine's scope widened after the owner's
  // consent, the conversation already reads as approve-for-me and editing extras must not re-consent
  // full access to the wider scope.
  const pv = view.data;
  const held =
    pv?.profile === "full-access" &&
    !!pv.scopeRevision &&
    pv.consentScope?.scopeRevision === pv.scopeRevision;
  let effective: "approve-for-me" | "full-access" | undefined;
  if (held) {
    effective = "full-access";
  } else if (pv?.profile === "approve-for-me") {
    effective = "approve-for-me";
  }
  const reads = [
    keys.org(orgId).device(device.id),
    keys.org(orgId).devices(),
    keys.org(orgId).conversation(grant.conversationId).permissions(),
  ];
  const action = useAppMutation({
    fn: (v: GrantInput) =>
      issueConversationGrant(orgId, device.id, v, {
        conversationId: grant.conversationId,
        profile: effective ?? "approve-for-me",
        expectedProfileRevision: grant.profileRevision,
        ...(effective === "full-access" &&
          pv?.scopeRevision && { consentScopeRevision: pv.scopeRevision }),
      }),
    invalidates: () => [...reads, keys.org(orgId).deviceOwner(device.id, "delegations")],
    onError: (e) => {
      toast.error(
        e instanceof ApiClientError && e.status === 409 && e.code !== "outside_grant_conflict"
          ? t("stale")
          : message(e),
      );
      for (const queryKey of reads) void qc.invalidateQueries({ queryKey });
    },
  });
  const form = useGrantForm({
    orgId,
    id: device.id,
    name: device.name ?? "",
    target: { conversationId: grant.conversationId },
    inline: true,
    confirm: (v) => action.mutate(v),
  });
  const ready = effective !== undefined;
  let viewReason: string | undefined;
  if (!form.stopPending && !view.isPending && !ready) {
    if (view.isError) {
      viewReason = t("unavailable");
    } else if (pv?.profile === "full-access" && !pv.scopeRevision) {
      viewReason = t("scopeUnavailable");
    } else {
      viewReason = t("stale");
    }
  }
  return (
    <Disclosure summary={t("extra")}>
      <Stack gap={8}>
        {form.body}
        {viewReason && (
          <Text variant="prose" tone="warn">
            {viewReason}
          </Text>
        )}
        <Stack direction="row">
          <Button
            variant="primary"
            density="dense"
            disabled={!form.valid || !ready}
            loading={action.isPending}
            onClick={form.submit}
          >
            {t("grant")}
          </Button>
        </Stack>
      </Stack>
    </Disclosure>
  );
}

export function GrantControls({
  orgId,
  id,
  name,
  target,
  targetTitle,
  grant,
  change,
  pending = false,
}: {
  orgId: string;
  id: string;
  name: string;
  targetTitle?: string | null | undefined;
  target: Target;
  grant: Grant | undefined;
  change: (input?: GrantInput) => void;
  pending?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const t = useTranslations("owner");
  const active = activeGrant(grant);
  return (
    <Stack gap={4}>
      {grant && (active || grant.stopPending) ? (
        <GrantSummary deviceId={id} orgId={orgId} grant={grant} />
      ) : (
        <Text tone="warn">{t("taskBlocked")}</Text>
      )}
      {active && <Text variant="prose">{t("withdrawHint")}</Text>}
      <Stack direction="row" wrap gap={8}>
        {!grant?.stopPending && (
          <Button density="dense" disabled={pending} onClick={() => setOpen(true)}>
            {t(active ? "edit" : "review")}
          </Button>
        )}
        {active && (
          <Button density="dense" disabled={pending} onClick={() => change()}>
            {t("turnOff")}
          </Button>
        )}
      </Stack>
      {open && (
        <GrantDialog
          orgId={orgId}
          id={id}
          name={name}
          target={target}
          targetTitle={targetTitle}
          close={() => setOpen(false)}
          confirm={(v) => {
            setOpen(false);
            change(v);
          }}
        />
      )}
    </Stack>
  );
}
export function TaskGrant({
  orgId,
  device,
  task,
}: {
  orgId: string;
  device: Device;
  task: { id: string; name: string; updatedAt: string; deviceGrantRevision: number };
}) {
  const read = useQuery({
    ...delegationsQuery(orgId, device.id),
    refetchInterval: 10000,
    retry: false,
  });
  const qc = useQueryClient();
  const toast = useToast();
  const t = useTranslations("owner");
  const message = useErrorMessage();
  const target = {
    taskId: task.id,
    taskUpdatedAt: task.updatedAt,
    expectedTaskRevision: task.deviceGrantRevision,
  };
  const grant = read.data?.delegations.find((g) => g.taskId === task.id);
  const reads = [keys.org(orgId).device(device.id), keys.org(orgId).automation(task.id)];
  const action = useAppMutation({
    fn: (v: GrantInput | Grant) =>
      "revision" in v
        ? revokeGrant(orgId, device.id, v)
        : issueTaskGrant(orgId, device.id, v, target),
    invalidates: () => reads,
    onError: (e) => {
      toast.error(
        e instanceof ApiClientError && e.status === 409 && e.code !== "outside_grant_conflict"
          ? t("stale")
          : message(e),
      );
      for (const queryKey of reads) void qc.invalidateQueries({ queryKey });
    },
  });
  return (
    <GrantControls
      key={JSON.stringify([task.id, task.updatedAt, task.deviceGrantRevision, grant?.revision])}
      orgId={orgId}
      id={device.id}
      name={device.name ?? ""}
      targetTitle={task.name}
      target={target}
      grant={grant}
      pending={action.isPending}
      change={(v) => {
        const decision = v ?? grant;
        if (decision) action.mutate(decision);
      }}
    />
  );
}
