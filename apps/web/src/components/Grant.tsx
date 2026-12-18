"use client";
import {
  Button,
  Checkbox,
  Dialog,
  Disclosure,
  Field,
  Input,
  Select,
  Stack,
  Text,
  TextLink,
  useToast,
} from "@capybara-hq/design";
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
  enrollment,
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

const defaultWorkspace = (deviceId: string) => `~/.capybara/workspace/${deviceId}`;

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
  return (
    <Stack gap={4}>
      {grant.stopPending && <Text tone="warn">{t("stopping")}</Text>}
      {activeGrant(grant) && (
        <>
          <Text>
            {grant.taskId
              ? t("taskMode")
              : grant.profile === "full-access"
                ? profile("fullAccess")
                : grant.profile === "approve-for-me"
                  ? profile("approveForMe")
                  : grant.profile === "request-approval"
                    ? profile("requestApproval")
                    : t("unavailable")}
          </Text>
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
const modes = {
  claude: ["manual", "acceptEdits", "auto", "plan", "bypassPermissions"],
  codex: ["read-only", "default", "untrusted", "full-access"],
  agy: ["default", "accept-edits", "auto", "plan", "yolo"],
};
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
  const task = target && "taskId" in target;
  const device = useQuery({ ...deviceQuery(orgId, id), retry: false });
  const machine = useQuery({ ...machineQuery(orgId, id), retry: false });
  const grants = useQuery({ ...delegationsQuery(orgId, id), enabled: !!target, retry: false });
  const latest = target
    ? grants.data?.delegations.find((g) =>
        "taskId" in target
          ? g.taskId === target.taskId
          : g.conversationId === target.conversationId,
      )
    : undefined;
  const m = machine.data;
  const binding = m && enrollment(m);
  const declarations =
    device.isSuccess && device.data.device.available
      ? device.data.device.provider?.declarations
      : null;
  const declared = declarations?.outsideSandbox === true;
  const allowed = declared && m?.ceiling?.outsideSandbox;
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
          latest?.requiresConfirmation,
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
  const removable = current
    ? (["directories", "hosts", "services"] as const).flatMap((group) => {
        if (group === "hosts" && !privateHostsAllowed) return [];
        if (group === "services" && !keepHostServices) return [];
        return current.scope[group].map((value) => ({
          key: `${group}:${value}`,
          label: group === "services" ? serviceName(value) : value,
        }));
      })
    : [];
  const dropped = current
    ? [
        ...(!privateHostsAllowed ? current.scope.hosts : []),
        ...(!keepHostServices ? current.scope.services.map(serviceName) : []),
        ...(current.scope.kinds.includes("outside-sandbox") && outsideDisallowed
          ? [t("outsideSandbox")]
          : []),
      ]
    : [];
  const [directory, setDirectory] = useState("");
  const [host, setHost] = useState("");
  const [agent, setAgent] = useState<keyof typeof modes>("claude");
  const [mode, setMode] = useState("manual");
  const [local, setLocal] = useState(false);
  const [customRoot, setCustomRoot] = useState("");
  const root = customRoot.trim() || defaultWorkspace(id);
  const stopPending = Boolean(latest?.stopPending || m?.retirement);
  const valid =
    snapshot &&
    !stale &&
    !stopPending &&
    (!task || target.expectedTaskRevision > 0) &&
    !machine.isError &&
    !m?.pending &&
    (!outside || allowed) &&
    (!host.trim() || privateHostsAllowed) &&
    (!local || (!keepLocal && hostServicesAllowed));
  const submit = () => {
    if (!valid || !binding) return;
    const services = [...keptServices];
    const scope: Scope = {
      kinds: [],
      services,
      serviceScopes: Object.fromEntries(
        services.map((key) => [key, current?.scope.serviceScopes[key]]),
      ),
      directories: keep("directories"),
      hosts: [...keptHosts],
    };
    if (outside) scope.kinds.push("outside-sandbox");
    if (directory.trim() && !scope.directories.includes(directory.trim()))
      scope.directories.push(directory.trim());
    if (privateHostsAllowed && host.trim() && !scope.hosts.includes(host.trim()))
      scope.hosts.push(host.trim());
    if (scope.directories.length) scope.kinds.push("directory");
    if (scope.hosts.length) scope.kinds.push("private-host");
    if ((hostServicesAllowed && local) || services.length) scope.kinds.push("host-service");
    if (hostServicesAllowed && local) {
      scope.services.push("local-agents.agents");
      scope.serviceScopes["local-agents.agents"] = {
        initiators: ["agent"],
        agents: [agent],
        modes: [mode],
        roots: [root],
      };
    }
    confirm({
      ...binding,
      scope,
      expectedRevision: latest?.revision ?? 0,
      ...(outside && { outsideConsent }),
    });
  };
  const body = (
    <Stack gap={12}>
      {!inline && (
        <>
          <Text>
            {name.trim() && name !== id ? t("identity", { device: name }) : t("personalDevice")}
          </Text>
          <Text variant="prose">
            {targetTitle?.trim() ||
              latest?.targetTitle?.trim() ||
              t(task ? "task" : "conversation")}
          </Text>
          {task && <Text variant="prose">{t("unattended")}</Text>}
        </>
      )}
      {m?.retirement && <Text tone="warn">{t("pendingStop")}</Text>}
      {stale && <Text tone="warn">{t("stale")}</Text>}
      {!inline && <Text variant="prose">{t("excluded")}</Text>}
      {!inline && <Text variant="prose">{t("withdrawHint")}</Text>}
      {latest?.stopPending && <Text tone="warn">{t("stopping")}</Text>}
      {current && (!inline || removable.length > 0) && (
        <Stack gap={4}>
          <Text tone="warn">{t("replace")}</Text>
          {!inline && <GrantSummary deviceId={id} orgId={orgId} grant={current} />}
          {removable.map(({ key, label }) => (
            <Checkbox
              key={key}
              label={t("include", { value: label })}
              checked={!removed.includes(key)}
              onChange={(checked) =>
                setRemoved((old) => (checked ? old.filter((k) => k !== key) : [...old, key]))
              }
            />
          ))}
        </Stack>
      )}
      {dropped.length > 0 && (
        <Text variant="prose" tone="warn">
          {t("droppedCeiling", { items: dropped.join(", ") })}
        </Text>
      )}
      {(outside || directory.trim() || host.trim() || local) && (
        <Text variant="prose" tone="warn">
          {[
            directory.trim(),
            host.trim(),
            outside && t("outsideSandbox"),
            local &&
              t("launchScopeShort", {
                agent,
                mode,
                root: root === defaultWorkspace(id) ? t("defaultWorkspace") : root,
              }),
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      )}
      {outside && allowed && !outsideConsent.enabled && (
        <Text variant="prose" tone="warn">
          {t("enableOutsideDevice")}
        </Text>
      )}
      <Disclosure summary={t("details")}>
        <Stack gap={8}>
          <Field label={t("directory")}>
            <Input value={directory} onChange={(e) => setDirectory(e.target.value)} />
          </Field>
          <Field label={t("host")}>
            <Input
              value={host}
              disabled={!privateHostsAllowed}
              onChange={(e) => setHost(e.target.value)}
            />
          </Field>
          <Checkbox
            label={t("outsideSandbox")}
            checked={outside}
            disabled={!allowed && !outside}
            onChange={setOutside}
          />
          {!allowed && !device.isPending && (
            <Text variant="prose">{t(declared ? "blocked" : "unavailable")}</Text>
          )}
          <Checkbox
            label={t("local")}
            checked={local}
            disabled={!hostServicesAllowed || keepLocal}
            onChange={setLocal}
          />
          {local && (
            <>
              <Field label={t("agent")}>
                <Select
                  value={agent}
                  options={Object.keys(modes).map((value) => ({ value, label: value }))}
                  onChange={(e) => {
                    const next = e.target.value as keyof typeof modes;
                    setAgent(next);
                    setMode(modes[next][0] ?? "");
                  }}
                />
              </Field>
              <Field label={t("mode")}>
                <Select
                  value={mode}
                  options={modes[agent].map((value) => ({ value, label: value }))}
                  onChange={(e) => setMode(e.target.value)}
                />
              </Field>
              <Field label={t("root")}>
                <Input
                  value={customRoot}
                  placeholder={t("defaultWorkspace")}
                  onChange={(e) => setCustomRoot(e.target.value)}
                />
              </Field>
              <Text variant="prose" tone="warn">
                {t("yolo")}
              </Text>
            </>
          )}
        </Stack>
      </Disclosure>
      {m?.pending && !m.retirement && <Text tone="warn">{t("pending")}</Text>}
      {(machine.isError || grants.isError || (m && !binding && !m.retirement && !m.pending)) && (
        <Text tone="warn">{t("unknown")}</Text>
      )}
      {!inline && <TextLink href={`/devices/${encodeURIComponent(id)}`}>{t("manage")}</TextLink>}
    </Stack>
  );
  return { valid: !!valid, stopPending, submit, body };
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

const hasExtras = (scope: Scope) => scope.kinds.length > 0;

/**
 * The inline line under an automatic mode: what it reaches (the sandbox, unless extras were
 * turned on) and the way to the device page, where extra permissions are set.
 */
export function GrantScopeLine({ deviceId, scope }: { deviceId: string; scope: Scope }) {
  const t = useTranslations("owner");
  return (
    <Stack direction="row" wrap gap={4}>
      <Text variant="small" tone="muted">
        {t(hasExtras(scope) ? "scopeExtra" : "scopeSandbox")}
      </Text>
      <TextLink href={`/devices/${encodeURIComponent(deviceId)}`}>{t("manage")}</TextLink>
    </Stack>
  );
}

/** A conversation's grant under its composer: what it covers, the way to extend it, turning it off. */
export function ConversationGrant({
  orgId,
  id,
  grant,
  change,
}: {
  orgId: string;
  id: string;
  grant: Grant;
  change: () => void;
}) {
  const t = useTranslations("owner");
  const active = activeGrant(grant);
  return (
    <Stack gap={4}>
      <GrantSummary deviceId={id} orgId={orgId} grant={grant} />
      {active && <GrantScopeLine deviceId={id} scope={grant.scope} />}
      {active && (
        <Stack direction="row" wrap gap={8}>
          <Button density="dense" onClick={change}>
            {t("turnOff")}
          </Button>
        </Stack>
      )}
    </Stack>
  );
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
  const effective: "approve-for-me" | "full-access" | undefined = held
    ? "full-access"
    : pv?.profile === "approve-for-me"
      ? "approve-for-me"
      : undefined;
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
  const viewReason =
    form.stopPending || view.isPending || ready
      ? undefined
      : view.isError
        ? t("unavailable")
        : pv?.profile === "full-access" && !pv.scopeRevision
          ? t("scopeUnavailable")
          : t("stale");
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
