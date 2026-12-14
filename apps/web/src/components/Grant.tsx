"use client";
import {
  Button,
  Checkbox,
  Dialog,
  Disclosure,
  Field,
  formatDateTime,
  Input,
  Select,
  Stack,
  Text,
  TextLink,
  useNow,
  useTimeZone,
  useToast,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import type { Device } from "../lib/devices";
import type { PermissionProfile } from "../lib/permissions";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import {
  delegationsQuery,
  enrollment,
  type Grant,
  type GrantInput,
  issueGrant,
  machineQuery,
  revokeGrant,
  type Scope,
  type Target,
} from "../lib/query/owner";
import { useErrorMessage } from "../lib/use-error-message";

export function Expiry({ expiresAt }: { expiresAt: number }) {
  const t = useTranslations("owner");
  const zone = useTimeZone();
  const now = useNow(1000);
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const remaining = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((v) => String(v).padStart(2, "0"))
    .join(":");
  return (
    <Text variant="small" tone={seconds <= 900 ? "warn" : "muted"}>
      {seconds
        ? t("expiry", {
            at: formatDateTime(new Date(expiresAt).toISOString(), "full", zone),
            remaining,
          })
        : t("ended")}
    </Text>
  );
}
export function GrantSummary({ grant }: { grant: Grant }) {
  const t = useTranslations("owner");
  const s = grant.scope;
  const now = useNow(1000);
  return (
    <Stack gap={4}>
      <Expiry expiresAt={grant.expiresAt} />
      {grant.expiresAt > now && grant.expiresAt - now <= 900000 && (
        <Text tone="warn">{t("reminder")}</Text>
      )}
      <Text variant="small">
        {[
          t("baseline"),
          ...s.directories,
          ...s.hosts,
          ...(s.kinds.includes("outside-sandbox") ? [t("outsideSandbox")] : []),
          ...s.services.flatMap((key) => {
            const scope = s.serviceScopes[key];
            if (key !== "local-agents.agents" || !scope || typeof scope !== "object") return [key];
            const fields = scope as Record<string, unknown>;
            return (["agent", "mode", "root"] as const).map((label) => {
              const values = fields[`${label}s`];
              return [t(label), Array.isArray(values) ? values.join(", ") : "—"].join(" · ");
            });
          }),
        ].join(" · ")}
      </Text>
    </Stack>
  );
}
const modes = {
  claude: ["manual", "acceptEdits", "auto", "plan", "bypassPermissions"],
  codex: ["read-only", "default", "untrusted", "full-access"],
  agy: ["default", "accept-edits", "auto", "plan", "yolo"],
};
export function GrantDialog({
  orgId,
  id,
  name,
  target,
  profile,
  close,
  confirm,
}: {
  orgId: string;
  id: string;
  name: string;
  target: Target | null;
  profile?: PermissionProfile;
  close: () => void;
  confirm: (input: GrantInput) => void;
}) {
  const t = useTranslations("owner");
  const task = target && "taskId" in target;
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
  const now = useNow(1000);
  const [start] = useState(now);
  const [hours, setHours] = useState(task ? 720 : 24);
  const expiresAt = start + hours * 3600000;
  const [preserve, setPreserve] = useState(false);
  const snapshot =
    binding && (!target || grants.isSuccess)
      ? JSON.stringify([binding, latest?.revision])
      : undefined;
  const [reviewed, setReviewed] = useState(snapshot);
  if (!reviewed && snapshot) setReviewed(snapshot);
  const stale = reviewed !== snapshot;
  const current = latest && !latest.revokedAt && latest.expiresAt > now ? latest : undefined;
  const [outside, setOutside] = useState(false);
  const [directory, setDirectory] = useState("");
  const [host, setHost] = useState("");
  const [agent, setAgent] = useState<keyof typeof modes>("claude");
  const [mode, setMode] = useState("manual");
  const [local, setLocal] = useState(false);
  const [root, setRoot] = useState(`~/.capybara/workspace/${id}`);
  const enabled =
    m?.ceiling?.outsideSandbox &&
    m.consents.some((c) => c.kind === "outsideSandbox" && !c.revokedAt);
  const valid =
    binding &&
    !stale &&
    (!preserve || !!current) &&
    !machine.isError &&
    !m?.pending &&
    !m?.retirement &&
    (!target || grants.isSuccess) &&
    (!outside || enabled) &&
    (!local || (m?.ceiling?.hostServices && root.trim())) &&
    expiresAt > now;
  const submit = () => {
    if (!valid || !binding) return;
    const scope: Scope = { kinds: [], services: [], serviceScopes: {}, directories: [], hosts: [] };
    if (preserve && current) {
      const { kinds, hosts, directories, services, serviceScopes } = current.scope;
      confirm({
        ...binding,
        kinds,
        hosts,
        directories,
        services,
        serviceScopes,
        expectedRevision: current.revision,
        expiresAt,
      });
      return;
    }
    if (outside) scope.kinds.push("outside-sandbox");
    if (directory.trim()) {
      scope.kinds.push("directory");
      scope.directories.push(directory.trim());
    }
    if (host.trim()) {
      scope.kinds.push("private-host");
      scope.hosts.push(host.trim());
    }
    if (local) {
      scope.kinds.push("host-service");
      scope.services.push("local-agents.agents");
      scope.serviceScopes["local-agents.agents"] = {
        initiators: ["agent"],
        agents: [agent],
        modes: [mode],
        roots: [root.trim()],
      };
    }
    confirm({ ...binding, ...scope, expectedRevision: latest?.revision ?? 0, expiresAt });
  };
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
          <Button variant="primary" disabled={!valid} onClick={submit}>
            {t("grant")}
          </Button>
        </>
      }
    >
      <Stack gap={12}>
        <Text>{t("identity", { device: name, id })}</Text>
        <Text variant="prose">
          {target
            ? "taskId" in target
              ? t("task", { id: target.taskId })
              : t("conversation", { id: target.conversationId })
            : t("new")}
        </Text>
        <Text variant="prose">
          {t(task ? "unattended" : profile === "full-access" ? "full" : "reviewed")}
        </Text>
        {m?.retirement && <Text tone="warn">{t("pendingStop")}</Text>}
        {stale && <Text tone="warn">{t("stale")}</Text>}
        {!preserve && <Text variant="prose">{t("excluded")}</Text>}
        {latest && !latest.revokedAt && latest.expiresAt > now && (
          <Stack gap={4}>
            <Checkbox label={t("preserve")} checked={preserve} onChange={setPreserve} />
            {!preserve && <Text tone="warn">{t("replace")}</Text>}
            <GrantSummary grant={latest} />
          </Stack>
        )}
        <Field label={t("duration")}>
          <Select
            value={String(hours)}
            options={(task ? [24, 168, 720] : [1, 8, 24]).map((h) => ({
              value: String(h),
              label: t("hours", { hours: h }),
            }))}
            onChange={(e) => setHours(Number(e.target.value))}
          />
        </Field>
        <Expiry expiresAt={expiresAt} />
        {!preserve && (outside || directory.trim() || host.trim() || local) && (
          <Text variant="prose" tone="warn">
            {[
              directory.trim(),
              host.trim(),
              outside && t("outsideSandbox"),
              local && t("launchScopeShort", { agent, mode, root: root.trim() }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        )}
        {preserve ? (
          <Text>{t("sameHint")}</Text>
        ) : (
          <Disclosure summary={t("details")}>
            <Stack gap={8}>
              <Field label={t("directory")}>
                <Input value={directory} onChange={(e) => setDirectory(e.target.value)} />
              </Field>
              <Field label={t("host")}>
                <Input value={host} onChange={(e) => setHost(e.target.value)} />
              </Field>
              <Checkbox
                label={t("outsideSandbox")}
                checked={outside}
                disabled={!enabled}
                onChange={setOutside}
              />
              {!enabled && (
                <Text variant="prose">
                  {t(m?.ceiling?.outsideSandbox ? "needSwitch" : "blocked")}
                </Text>
              )}
              <Checkbox
                label={t("local")}
                checked={local}
                disabled={!m?.ceiling?.hostServices}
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
                    <Input value={root} onChange={(e) => setRoot(e.target.value)} />
                  </Field>
                  <Text variant="prose" tone="warn">
                    {t("yolo")}
                  </Text>
                </>
              )}
            </Stack>
          </Disclosure>
        )}
        {(machine.isError || grants.isError || (m && !binding) || m?.pending) && (
          <Text tone="warn">{t("unknown")}</Text>
        )}
        <TextLink href={`/devices/${encodeURIComponent(id)}`}>{t("manage")}</TextLink>
      </Stack>
    </Dialog>
  );
}

export function GrantControls({
  orgId,
  id,
  name,
  target,
  grant,
  profile,
}: {
  orgId: string;
  id: string;
  name: string;
  target: Target;
  grant: Grant | undefined;
  profile?: PermissionProfile;
}) {
  const [open, setOpen] = useState(false);
  const t = useTranslations("owner");
  const now = useNow(1000);
  const toast = useToast();
  const message = useErrorMessage();
  const active = grant && !grant.revokedAt && grant.expiresAt > now;
  const action = useAppMutation({
    fn: (v: GrantInput | Grant) =>
      "revision" in v ? revokeGrant(orgId, id, v) : issueGrant(orgId, id, v, target),
    invalidates: () => [keys.org(orgId).device(id)],
    onError: (e) => toast.error(message(e)),
  });
  return (
    <Stack gap={4}>
      {active ? <GrantSummary grant={grant} /> : <Text tone="warn">{t("taskBlocked")}</Text>}
      <Stack direction="row" wrap gap={8}>
        <Button density="dense" disabled={action.isPending} onClick={() => setOpen(true)}>
          {t(active ? "renew" : "review")}
        </Button>
        {active && (
          <Button density="dense" disabled={action.isPending} onClick={() => action.mutate(grant)}>
            {t("revoke")}
          </Button>
        )}
      </Stack>
      {open && (
        <GrantDialog
          orgId={orgId}
          id={id}
          name={name}
          target={target}
          {...(profile && { profile })}
          close={() => setOpen(false)}
          confirm={(v) => {
            setOpen(false);
            action.mutate(v);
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
  task: { id: string; updatedAt: string };
}) {
  const read = useQuery({
    ...delegationsQuery(orgId, device.id),
    refetchInterval: 10000,
    retry: false,
  });
  return (
    <GrantControls
      key={task.updatedAt}
      orgId={orgId}
      id={device.id}
      name={device.name ?? device.id}
      target={{ taskId: task.id, taskUpdatedAt: task.updatedAt }}
      grant={read.data?.delegations.find((g) => g.taskId === task.id)}
    />
  );
}
