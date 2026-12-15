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
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { type Device, deviceHasOwner } from "../lib/devices";

import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import {
  activeGrant,
  changeConsent,
  decideHost,
  delegationsQuery,
  type Gate,
  type Grant,
  hostDecisionsQuery,
  lower,
  type Machine,
  machineQuery,
  retire,
  revokeGrant,
} from "../lib/query/owner";
import { useErrorMessage } from "../lib/use-error-message";
import { GrantSummary, useServiceName } from "./Grant";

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
function enrollmentKey(orgId: string, id: string, m: Machine | undefined) {
  if (!m?.ceiling || m.pending || m.retirement) return null;
  return JSON.stringify([orgId, id, m.machineId, m.ceiling.epoch, m.ceiling.revision]);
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
  run: () => Promise<unknown>;
};
export function OwnerSections({ orgId, device }: { orgId: string; device: Device }) {
  const t = useTranslations("owner");
  const personal = useTranslations("devices")("personal");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const { id } = device;
  const owner = deviceHasOwner(device);
  const [decision, setDecision] = useState<Decision>();
  const machine = useQuery({ ...machineQuery(orgId, id), retry: false, refetchInterval: 10000 });
  const grants = useQuery({
    ...delegationsQuery(orgId, id),
    enabled: owner,
    retry: false,
    refetchInterval: 10000,
  });
  const m = machine.data;
  const current = owner && machine.isSuccess ? enrollmentKey(orgId, id, m) : null;
  // The machine can refresh independently while Overview is unmounted. A cached
  // or in-flight host read cannot prove it belongs to the enrollment on mount.
  const [hostEnrollment, setHostEnrollment] = useState<string | null>(null);
  const enrollmentReady = current !== null && hostEnrollment === current;
  useEffect(() => {
    if (current === hostEnrollment) return;
    if (current !== null) {
      qc.removeQueries({ queryKey: hostDecisionsQuery(orgId, id).queryKey, exact: true });
    }
    setHostEnrollment(current);
  }, [current, hostEnrollment, qc, orgId, id]);
  const hosts = useQuery({
    ...hostDecisionsQuery(orgId, id),
    enabled: enrollmentReady,
    retry: false,
    refetchInterval: 10000,
  });
  const now = useNow(1000);
  const write = useAppMutation({
    fn: (d: Decision) => d.run(),
    invalidates: () => [keys.org(orgId).device(id), keys.org(orgId).devices()],
    onSuccess: () => setDecision(undefined),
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
  const grantName = (g: Grant) => g.targetTitle?.trim() || t(g.taskId ? "task" : "conversation");
  const serviceDetails = (service: string, digest: string | null) => (
    <Disclosure summary={t("serviceDetails")}>
      <Text variant="small">{service}</Text>
      <Text variant="small">{digest}</Text>
    </Disclosure>
  );
  const reviewedHost = decision?.host;
  if (
    reviewedHost &&
    !pendingHosts?.some((p) => matchesIntent(p, reviewedHost) && canApprove(m, p, now))
  ) {
    setDecision(undefined);
  }

  // A cache update can precede React's next render. Check both reads again for
  // immediate denials as well as the final click in an approval dialog.
  const submit = (d: Decision) => {
    const reviewed = d.host;
    if (reviewed) {
      const machineState = qc.getQueryState<Machine>(machineQuery(orgId, id).queryKey);
      const hostState = qc.getQueryState<typeof hosts.data>(hostDecisionsQuery(orgId, id).queryKey);
      const intent = hostState?.data?.pending.find((p) => matchesIntent(p, reviewed));
      if (
        !enrollmentReady ||
        machineState?.status !== "success" ||
        enrollmentKey(orgId, id, machineState.data) !== current ||
        hostState?.status !== "success" ||
        !intent ||
        (reviewed.allow && !canApprove(machineState.data, intent, Date.now()))
      ) {
        setDecision(undefined);
        return;
      }
    }
    write.mutate(d);
  };
  const failure = machine.error ?? (owner ? (grants.error ?? hostError) : null);
  if (failure && (failure.status === 403 || failure.status === 404) && !m) return null;
  const debt = m?.retirement;
  const identity = t("yourDevice", { device: device.name ?? personal });
  const ask = (title: string, detail: string, run: Decision["run"], host?: Decision["host"]) => (
    <Button
      density="dense"
      onClick={() => setDecision({ title, detail, run, ...(host && { host }) })}
    >
      {title}
    </Button>
  );
  const gates: Gate[] = ["outsideSandbox", "hostServices"];
  const live = grants.data?.delegations.filter((g) => g.stopPending || activeGrant(g)) ?? [];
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
      {debt && (
        <FormSection id="pending-stop" title={t("debt")}>
          <Stack gap={8}>
            <Text variant="prose" tone="warn">
              {t("pendingStop")}
            </Text>
            {debt.machineId && (
              <>
                <Text variant="h3">{t("reboot")}</Text>
                <Text variant="prose">{t("restart")}</Text>
              </>
            )}
            {!machine.isError && (
              <Button
                density="dense"
                disabled={machine.isFetching || write.isPending}
                onClick={() =>
                  setDecision({
                    title: t("retire"),
                    detail:
                      m?.retirementRequiresSignIn === true
                        ? [t("retireWarning"), t("retireSignIn")].join(" ")
                        : t("retireWarning"),
                    run: () => retire(orgId, id, debt),
                  })
                }
              >
                {t("retire")}
              </Button>
            )}
          </Stack>
        </FormSection>
      )}
      {owner && m && !debt && (
        <FormSection id="consents" title={t("ceiling")} description={identity}>
          <Stack gap={12}>
            {m.pending && <Text tone="warn">{t("pending")}</Text>}
            {!m.ceiling ? (
              <Text variant="prose">{t("unknown")}</Text>
            ) : (
              gates.map((gate) => {
                const allowed = m.ceiling?.[gate] && device.provider?.declarations?.[gate];
                const enabled = m.consents.some((c) => c.kind === gate && !c.revokedAt);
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
                          () => changeConsent(orgId, id, m, gate, !enabled),
                        )}
                      {m.ceiling?.[gate] &&
                        ask(t("lower"), t("lowerWarning", { gate: t(gate) }), () =>
                          lower(orgId, id, m, gate),
                        )}
                    </Stack>
                  </Subsection>
                );
              })
            )}
            {m.consents
              .filter((c) => c.kind === "service" && !c.revokedAt && c.service)
              .map((c) => (
                <Subsection key={c.id} title={serviceName(c.service ?? "")}>
                  {serviceDetails(c.service ?? "", c.filesDigest)}
                  {ask(t("revoke"), t("withdraw", { gate: serviceName(c.service ?? "") }), () =>
                    changeConsent(orgId, id, m, "service", false, c.service ?? undefined),
                  )}
                </Subsection>
              ))}
            {pendingHosts?.map((p) => (
              <Subsection key={p.intentId} title={serviceName(p.service)}>
                {serviceDetails(p.service, p.digest)}
                <Text variant="prose">{t("digest")}</Text>
                {p.expiresAt === undefined ? (
                  <Text tone="warn">{t("unavailable")}</Text>
                ) : (
                  <HostDecisionExpiry expiresAt={p.expiresAt} />
                )}
                <Stack direction="row" gap={8} wrap>
                  {canApprove(m, p, now) &&
                    ask(
                      t("allow"),
                      [serviceName(p.service), t("digest")].join(" "),
                      () => decideHost(orgId, id, p.intentId, true),
                      { ...p, allow: true },
                    )}
                  <Button
                    density="dense"
                    onClick={() =>
                      submit({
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
      )}
      {owner && grants.data && (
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
                        disabled={
                          write.isPending || (!!g.conversationId && g.profileRevision == null)
                        }
                        onClick={() =>
                          write.mutate({
                            title: t("turnOff"),
                            detail: grantName(g),
                            run: () => revokeGrant(orgId, id, g),
                          })
                        }
                      >
                        {t("turnOff")}
                      </Button>
                    )
                  }
                >
                  <GrantSummary deviceId={id} orgId={orgId} grant={g} />
                  {activeGrant(g) && (
                    <TextLink
                      href={
                        g.taskId
                          ? `/automations/${encodeURIComponent(g.taskId)}`
                          : `/chat/${encodeURIComponent(g.conversationId ?? "")}`
                      }
                    >
                      {t("edit")}
                    </TextLink>
                  )}
                </ItemListItem>
              ))}
            </ItemList>
          )}
        </FormSection>
      )}
      {decision && (
        <Dialog
          open
          title={decision.title}
          onOpenChange={(open) => {
            if (!open && !write.isPending) setDecision(undefined);
          }}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => setDecision(undefined)}
                disabled={write.isPending}
              >
                {t("cancel")}
              </Button>
              <Button variant="primary" loading={write.isPending} onClick={() => submit(decision)}>
                {decision.title}
              </Button>
            </>
          }
        >
          <Stack gap={8}>
            <Text>{identity}</Text>
            <Text variant="prose">{decision.detail}</Text>
            {decision.host && serviceDetails(decision.host.service, decision.host.digest)}
          </Stack>
        </Dialog>
      )}
    </>
  );
}
