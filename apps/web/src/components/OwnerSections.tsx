"use client";
import {
  Button,
  Dialog,
  Disclosure,
  FormSection,
  formatDateTime,
  ItemList,
  ItemListItem,
  Stack,
  Subsection,
  Text,
  TextLink,
  useNow,
  useTimeZone,
  useToast,
} from "@capybara-hq/design";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useLayoutEffect, useRef, useState } from "react";
import { type Device, deviceHasOwner } from "../lib/devices";

import { retryOnMountOf } from "../lib/query/client";
import { keys } from "../lib/query/keys";
import { restartBinding } from "../lib/query/local-restart";
import { useAppMutation } from "../lib/query/mutation";
import {
  activeGrant,
  changeConsent,
  decideHost,
  delegationsQuery,
  type Gate,
  type Grant,
  hasOldWork,
  hostDecisionsQuery,
  lower,
  type Machine,
  machineQuery,
  retire,
  revokeGrant,
} from "../lib/query/owner";
import { useErrorMessage } from "../lib/use-error-message";
import { ConversationGrantEditor, GrantSummary, useServiceName } from "./Grant";
import { OwnerRestart } from "./OwnerRestart";
import { useIncomingReview } from "./owner-review";

function HostDecisionExpiry({ expiresAt }: { expiresAt: number }) {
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
type HostIntent = { intentId: string; service: string; digest: string; expiresAt?: number };

function matchesIntent(current: HostIntent, reviewed: HostIntent) {
  return (
    current.intentId === reviewed.intentId &&
    current.service === reviewed.service &&
    current.digest === reviewed.digest
  );
}

function canApprove(m: Machine | undefined, intent: HostIntent, now: number) {
  return m?.ceiling?.hostServices && intent.expiresAt !== undefined && intent.expiresAt > now;
}

type Decision = {
  title: string;
  detail: string;
  host?: HostIntent & { allow: boolean };
  returnToSetup?: () => void;
  valid?: () => boolean;
  run: () => Promise<unknown>;
};

type OwnerT = ReturnType<typeof useTranslations<"owner">>;

function ServiceDetails({ service, digest }: { service: string; digest: string | null }) {
  const t = useTranslations("owner");
  return (
    <Disclosure summary={t("serviceDetails")}>
      <Text variant="small">{service}</Text>
      <Text variant="small">{digest}</Text>
    </Disclosure>
  );
}

function buildRetirementSummary(m: Machine | undefined, t: OwnerT): string | undefined {
  const debt = m?.retirementUnsupported ? undefined : m?.retirement;
  const group = m?.retirementGroup;
  if (!group || !debt) return undefined;
  const { origin, hasUnknownEpoch, ...counts } = group;
  const source = {
    "unknown-at-cutover": t("retireCutover"),
    cloud: t("retireCloud"),
    enrollment: debt.machineId === m?.machineId ? t("retireCurrent") : t("retirePrevious"),
  }[origin];
  return [
    source,
    t("retireCounts", counts),
    hasUnknownEpoch && t("retireEpochUnknown"),
    t("retireScope"),
  ]
    .filter(Boolean)
    .join(" ");
}

function PendingStopSection({
  orgId,
  deviceId,
  machine,
  isError,
  busy,
  onDecide,
}: {
  orgId: string;
  deviceId: string;
  machine: Machine | undefined;
  isError: boolean;
  busy: boolean;
  onDecide(d: Decision): void;
}) {
  const unsupported = useTranslations("errors.device")("retirement_unsupported");
  const t = useTranslations("owner");
  const debt = machine?.retirementUnsupported ? undefined : machine?.retirement;
  const summary = buildRetirementSummary(machine, t);
  return (
    <FormSection id="pending-stop" title={t("debt")}>
      <Stack gap={8}>
        <Text variant="prose" tone="warn">
          {machine?.retirementUnsupported ? unsupported : t("pendingStop")}
        </Text>
        {summary && <Text variant="prose">{summary}</Text>}
        {debt?.machineId && (
          <>
            <Text variant="h3">{t("reboot")}</Text>
            <Text variant="prose">{t("restart")}</Text>
          </>
        )}
        {debt && !isError && (
          <Button
            density="dense"
            disabled={busy}
            onClick={() =>
              onDecide({
                title: t("retire"),
                detail: [
                  summary,
                  t("retireWarning"),
                  machine?.retirementRequiresSignIn && t("retireSignIn"),
                ]
                  .filter(Boolean)
                  .join(" "),
                run: () => retire(orgId, deviceId, debt),
              })
            }
          >
            {t("retire")}
          </Button>
        )}
      </Stack>
    </FormSection>
  );
}

function ConsentsSection({
  orgId,
  device,
  machine,
  identity,
  pendingHosts,
  now,
  serviceName,
  onAsk,
  onSubmit,
}: {
  orgId: string;
  device: Device;
  machine: Machine;
  identity: string;
  pendingHosts: HostIntent[] | undefined;
  now: number;
  serviceName(service: string): string;
  onAsk(d: Decision): void;
  onSubmit(d: Decision): void;
}) {
  const t = useTranslations("owner");
  const { id } = device;
  const gates: Gate[] = ["outsideSandbox", "hostServices"];
  const ask = (title: string, detail: string, run: Decision["run"], host?: Decision["host"]) => (
    <Button density="dense" onClick={() => onAsk({ title, detail, run, ...(host && { host }) })}>
      {title}
    </Button>
  );
  return (
    <FormSection id="consents" title={t("ceiling")} description={identity}>
      <Stack gap={12}>
        {machine.pending && <Text tone="warn">{t("pending")}</Text>}
        {!machine.ceiling ? (
          <Text variant="prose">{t("unknown")}</Text>
        ) : (
          gates.map((gate) => {
            const allowed = machine.ceiling?.[gate] && device.provider?.declarations?.[gate];
            const enabled = machine.consents.some((c) => c.kind === gate && !c.revokedAt);
            return (
              <Subsection
                key={gate}
                title={t(gate)}
                description={allowed ? t(enabled ? "on" : "off") : t("blocked")}
              >
                <Stack direction="row" wrap gap={8}>
                  {(enabled || allowed) &&
                    ask(
                      t(enabled ? "disable" : "enable"),
                      t(enabled ? "withdraw" : "enableHint", { gate: t(gate) }),
                      () => changeConsent(orgId, id, machine, gate, !enabled),
                    )}
                  {machine.ceiling?.[gate] &&
                    ask(t("lower"), t("lowerWarning", { gate: t(gate) }), () =>
                      lower(orgId, id, machine, gate),
                    )}
                </Stack>
              </Subsection>
            );
          })
        )}
        {machine.consents
          .filter((c) => c.kind === "service" && !c.revokedAt && c.service)
          .map((c) => (
            <Subsection key={c.id} title={serviceName(c.service ?? "")}>
              <ServiceDetails service={c.service ?? ""} digest={c.filesDigest} />
              {ask(t("revoke"), t("withdraw", { gate: serviceName(c.service ?? "") }), () =>
                changeConsent(orgId, id, machine, "service", false, c.service ?? undefined),
              )}
            </Subsection>
          ))}
        {pendingHosts?.map((p) => (
          <Subsection key={p.intentId} title={serviceName(p.service)}>
            <ServiceDetails service={p.service} digest={p.digest} />
            <Text variant="prose">{t("digest")}</Text>
            {p.expiresAt === undefined ? (
              <Text tone="warn">{t("unavailable")}</Text>
            ) : (
              <HostDecisionExpiry expiresAt={p.expiresAt} />
            )}
            <Stack direction="row" gap={8} wrap>
              {canApprove(machine, p, now) &&
                ask(
                  t("allow"),
                  [serviceName(p.service), t("digest")].join(" "),
                  () => decideHost(orgId, id, p.intentId, true),
                  { ...p, allow: true },
                )}
              <Button
                density="dense"
                onClick={() =>
                  onSubmit({
                    host: { ...p, allow: false },
                    title: p.service,
                    detail: p.digest,
                    run: () => decideHost(orgId, id, p.intentId, false),
                  })
                }
              >
                {t("deny")}
              </Button>
            </Stack>
          </Subsection>
        ))}
      </Stack>
    </FormSection>
  );
}

function ActiveGrantAction({
  orgId,
  device,
  grant,
}: {
  orgId: string;
  device: Device;
  grant: Grant;
}) {
  const t = useTranslations("owner");
  if (!activeGrant(grant)) return null;
  if (grant.taskId) {
    return (
      <TextLink href={`/automations/${encodeURIComponent(grant.taskId)}`}>{t("edit")}</TextLink>
    );
  }
  if (grant.conversationId && grant.profile && grant.profileRevision != null) {
    return (
      <ConversationGrantEditor
        key={`${grant.id}:${grant.revision}`}
        orgId={orgId}
        device={device}
        grant={{
          ...grant,
          conversationId: grant.conversationId,
          profile: grant.profile,
          profileRevision: grant.profileRevision,
        }}
      />
    );
  }
  return null;
}

function DelegationsSection({
  orgId,
  device,
  delegations,
  pending,
  onRevoke,
}: {
  orgId: string;
  device: Device;
  delegations: Grant[];
  pending: boolean;
  onRevoke(d: Decision): void;
}) {
  const t = useTranslations("owner");
  const grantName = (g: Grant) => g.targetTitle?.trim() || t(g.taskId ? "task" : "conversation");
  const live = delegations.filter((g) => g.stopPending || activeGrant(g));
  return (
    <FormSection id="delegations" title={t("grants")}>
      {live.length > 0 && <Text variant="prose">{t("withdrawHint")}</Text>}
      {live.length === 0 ? (
        <Text tone="muted">{t("empty")}</Text>
      ) : (
        <ItemList label={t("grants")}>
          {live.map((g) => (
            <ItemListItem
              key={g.id}
              title={grantName(g)}
              actions={
                activeGrant(g) && (
                  <Button
                    density="dense"
                    disabled={pending || (!!g.conversationId && g.profileRevision == null)}
                    onClick={() =>
                      onRevoke({
                        title: t("turnOff"),
                        detail: grantName(g),
                        run: () => revokeGrant(orgId, device.id, g),
                      })
                    }
                  >
                    {t("turnOff")}
                  </Button>
                )
              }
            >
              <GrantSummary deviceId={device.id} orgId={orgId} grant={g} />
              <ActiveGrantAction orgId={orgId} device={device} grant={g} />
            </ItemListItem>
          ))}
        </ItemList>
      )}
    </FormSection>
  );
}

export function OwnerSections({ orgId, device }: { orgId: string; device: Device }) {
  const t = useTranslations("owner");
  const personal = useTranslations("devices")("personal");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const { id } = device;
  const owner = deviceHasOwner(device);
  const [decision, setDecision] = useState<Decision>();
  const submitted = useRef<Decision | null>(null);
  const machineRead = machineQuery(orgId, id);
  const machine = useQuery({
    ...machineRead,
    retry: false,
    refetchInterval: 10000,
  });
  const grantRead = delegationsQuery(orgId, id);
  const grants = useQuery({
    ...grantRead,
    enabled: owner,
    retryOnMount: retryOnMountOf(grantRead.queryKey),
    retry: false,
    refetchInterval: 10000,
  });
  const m = machine.data;
  const ownedMachine = owner && machine.isSuccess ? m : undefined;
  const hostRead = hostDecisionsQuery(orgId, id, ownedMachine);
  const enrollmentReady = hostRead.enabled;
  const hosts = useQuery({
    ...hostRead,
    retryOnMount: retryOnMountOf(hostRead.queryKey),
    retry: false,
    refetchInterval: 10000,
  });
  const now = useNow(1000);
  const write = useAppMutation({
    fn: (d: Decision) => d.run(),
    invalidates: () => [keys.org(orgId).device(id), keys.org(orgId).devices()],
    onSuccess: (_, d) => {
      setDecision(undefined);
      d.returnToSetup?.();
    },
    onError: (e) => {
      setDecision(undefined);
      toast.error(errorMessage(e));
      void qc.invalidateQueries({ queryKey: keys.org(orgId).device(id) });
    },
  });
  // Device invalidation refreshes both reads in parallel. A conflict can precede the
  // pending flag, and disabling the query retains its previous data and error.
  const conflict = hosts.error?.status === 409;
  const pendingHosts = enrollmentReady && hosts.isSuccess ? hosts.data.pending : undefined;
  const hostError =
    enrollmentReady && !(conflict && (machine.isFetching || hosts.isFetching)) ? hosts.error : null;
  const serviceName = useServiceName(
    orgId,
    !!pendingHosts?.length || !!m?.consents.some((c) => c.kind === "service" && !c.revokedAt),
  );
  useIncomingReview(orgId, id, ({ intent, returnToSetup, valid }) => {
    if (
      !owner ||
      decision ||
      write.isPending ||
      !intent.expiresAt ||
      intent.expiresAt <= Date.now()
    )
      return;
    setDecision({
      title: t("allow"),
      detail: t("serviceScope"),
      host: { ...intent, allow: true },
      run: () => decideHost(orgId, id, intent.intentId, true),
      returnToSetup,
      valid,
    });
  });
  // The account and device belong to the outer page. A cache update can invalidate
  // the review before that page renders again, including between the offer and mount.
  useLayoutEffect(() => {
    const valid = decision?.valid;
    if (!valid || write.isPending) return;
    const check = () => {
      if (!valid()) setDecision((current) => (current === decision ? undefined : current));
    };
    check();
    return qc.getQueryCache().subscribe((event) => {
      if (event.type === "updated" || event.type === "removed") check();
    });
  }, [decision, qc, write.isPending]);
  const cancel = () => {
    if (write.isPending) return;
    setDecision(undefined);
    decision?.returnToSetup?.();
  };
  const reviewedHost = decision?.host;
  if (
    reviewedHost &&
    !(decision.returnToSetup && write.isPending) &&
    !pendingHosts?.some((p) => matchesIntent(p, reviewedHost) && canApprove(m, p, now))
  ) {
    setDecision(undefined);
  }

  // A cache update can precede React's next render. Check both reads again for
  // immediate denials as well as the final click in an approval dialog.
  const submit = (d: Decision) => {
    if (d.returnToSetup && submitted.current === d) return;
    const reviewed = d.host;
    if (reviewed) {
      const machineState = qc.getQueryState<Machine>(machineRead.queryKey);
      const hostState = qc.getQueryState<typeof hosts.data>(hostRead.queryKey);
      const intent = hostState?.data?.pending.find((p) => matchesIntent(p, reviewed));
      const hostValid =
        (!d.valid || d.valid()) &&
        enrollmentReady &&
        machineState?.status === "success" &&
        hashKey(hostDecisionsQuery(orgId, id, machineState.data).queryKey) ===
          hashKey(hostRead.queryKey) &&
        hostState?.status === "success" &&
        intent !== undefined &&
        (!reviewed.allow || canApprove(machineState.data, intent, Date.now()));
      if (!hostValid) {
        setDecision(undefined);
        return;
      }
    }
    if (d.returnToSetup) submitted.current = d;
    write.mutate(d);
  };
  const failure = machine.error ?? (owner ? (grants.error ?? hostError) : null);
  if (failure && (failure.status === 403 || failure.status === 404) && !m) return null;
  const identity = t("yourDevice", { device: device.name ?? personal });
  return (
    <>
      {failure && (
        <FormSection id="permissions-error" title={t("unavailable")}>
          <Text tone="warn">{errorMessage(failure)}</Text>
          <Button
            onClick={() => void qc.invalidateQueries({ queryKey: keys.org(orgId).device(id) })}
          >
            {t("retry")}
          </Button>
        </FormSection>
      )}
      {hasOldWork(m) && (
        <PendingStopSection
          orgId={orgId}
          deviceId={id}
          machine={m}
          isError={machine.isError}
          busy={machine.isFetching || write.isPending}
          onDecide={setDecision}
        />
      )}
      <Recovery orgId={orgId} device={device} machine={ownedMachine} serviceName={serviceName} />
      {owner && m && !hasOldWork(m) && (
        <ConsentsSection
          orgId={orgId}
          device={device}
          machine={m}
          identity={identity}
          pendingHosts={pendingHosts}
          now={now}
          serviceName={serviceName}
          onAsk={setDecision}
          onSubmit={submit}
        />
      )}
      {owner && grants.data && (
        <DelegationsSection
          orgId={orgId}
          device={device}
          delegations={grants.data.delegations}
          pending={write.isPending}
          onRevoke={(d) => write.mutate(d)}
        />
      )}
      {decision && (
        <DecisionDialog
          decision={decision}
          identity={identity}
          serviceName={serviceName}
          pending={write.isPending}
          cancel={cancel}
          submit={submit}
        />
      )}
    </>
  );
}

function DecisionDialog({
  decision,
  identity,
  serviceName,
  pending,
  cancel,
  submit,
}: {
  decision: Decision;
  identity: string;
  serviceName(service: string): string;
  pending: boolean;
  cancel(): void;
  submit(d: Decision): void;
}) {
  const t = useTranslations("owner");
  return (
    <Dialog
      open
      title={
        decision.returnToSetup && decision.host
          ? t("reviewService", { service: serviceName(decision.host.service) })
          : decision.title
      }
      closeBlocked={pending}
      initialFocus={decision.host ? "cancel" : undefined}
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
      footer={
        <>
          <Button variant="ghost" onClick={cancel} disabled={pending}>
            {t("cancel")}
          </Button>
          <Button variant="primary" loading={pending} onClick={() => submit(decision)}>
            {decision.title}
          </Button>
        </>
      }
    >
      <Stack gap={8}>
        <Text>{identity}</Text>
        {decision.returnToSetup ? (
          <>
            <Text variant="prose">{t("serviceRisk")}</Text>
            <Text variant="small" tone="muted">
              {decision.detail}
            </Text>
          </>
        ) : (
          <Text variant="prose">{decision.detail}</Text>
        )}
        {decision.host && (
          <ServiceDetails service={decision.host.service} digest={decision.host.digest} />
        )}
      </Stack>
    </Dialog>
  );
}

function Recovery({
  orgId,
  device,
  machine,
  serviceName,
}: {
  orgId: string;
  device: Device;
  machine: Machine | undefined;
  serviceName: (id: string) => string;
}) {
  const binding = restartBinding(device, machine);
  if (!binding || !device.machine) return null;
  const { name } = device.machine;
  return (
    <OwnerRestart
      key={JSON.stringify([orgId, device.id, binding, name])}
      diagnosticOnly={hasOldWork(machine)}
      binding={binding}
      orgId={orgId}
      deviceId={device.id}
      deviceName={name}
      serviceName={serviceName}
    />
  );
}
