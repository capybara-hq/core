"use client";

import {
  Button,
  DangerConfirm,
  FormSection,
  formatDateTime,
  ItemList,
  Stack,
  Subsection,
  Text,
  useTimeZone,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { ApiClientError } from "../lib/api";
import { type Device, type DevicePrivateHost, revokeDevicePrivateHost } from "../lib/devices";
import { retryOnMountOf } from "../lib/query/client";
import { devicePrivateHostsQuery } from "../lib/query/devices";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import {
  delegationsQuery,
  machineKeysQuery,
  requestsQuery,
  signingKeysQuery,
} from "../lib/query/signing";
import {
  eligibleConsent,
  encode64,
  removeConsent,
  removeKey,
  revokeDelegation,
  type SignedApproval,
  type SigningKey,
  type SigningRequest,
  statementChallenge,
} from "../lib/signing";
import { useErrorMessage } from "../lib/use-error-message";
import { FormError } from "./form-error";
import { SigningCard } from "./SigningCard";

/**
 * Approvals (device model simplification §6.8), on a device with an owner in place of the network
 * setting: the private hosts the device remembers from approvals in conversations, each with
 * Revoke (typing the host; the kernel stops the device's running commands). A read the kernel
 * refuses draws nothing; another failure draws the error and Retry.
 *
 * Then, while the owner allows host services, the ones the computer allows (read only: they are
 * revoked on the computer), each with its files' digest abbreviated.
 */
export function DeviceApprovalsSection({ orgId, device }: { orgId: string; device: Device }) {
  const t = useTranslations("devices.approvals");
  const toast = useToast();
  const zone = useTimeZone();
  const errorMessage = useErrorMessage();
  const q = devicePrivateHostsQuery(orgId, device.id);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const [revoking, setRevoking] = useState<DevicePrivateHost | null>(null);
  const qc = useQueryClient();
  const hostsKey = keys.org(orgId).devicePrivateHosts(device.id);
  const revoke = useAppMutation({
    fn: (hostId: string) => revokeDevicePrivateHost(orgId, device.id, hostId),
    invalidates: () => [hostsKey],
    // already revoked elsewhere: read the list again so the stale row goes
    onError: (e) => {
      if (e.code === "device.private_host_not_found")
        void qc.invalidateQueries({ queryKey: hostsKey });
    },
  });
  if (read.isError && refused(read.error)) return null;
  const items = read.data?.items;
  return (
    <FormSection
      id="approvals"
      title={t("title")}
      description={t("description")}
      {...(items === undefined && !read.isError
        ? { loading: { items: [{ lines: 2, buttons: 1 }] } }
        : {})}
    >
      {read.isError && items === undefined ? (
        <Stack gap={8}>
          <FormError message={t("loadFailed")} />
          <div>
            <Button density="dense" onClick={() => void read.refetch()}>
              {t("retry")}
            </Button>
          </div>
        </Stack>
      ) : items === undefined ? null : (
        <Subsection title={t("label")}>
          <ItemList
            label={t("label")}
            rows={items.map((h) => ({
              id: h.id,
              title: h.host,
              meta: t("approvedAt", { at: formatDateTime(h.createdAt, "full", zone) }),
              actions: (
                <Button
                  density="dense"
                  aria-label={t("revokeLabel", { host: h.host })}
                  onClick={() => setRevoking(h)}
                >
                  {t("revoke")}
                </Button>
              ),
            }))}
            empty={t("empty")}
          />
        </Subsection>
      )}
      {/* only while the owner allows them: off, never or not reported, the rules line says it */}
      {device.hostServices?.state === "on" && (
        <HostServices services={device.hostServices.services} />
      )}
      <DangerConfirm
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title={t("revokeTitle", { host: revoking?.host ?? "" })}
        description={<Text variant="prose">{t("revokeHint", { host: revoking?.host ?? "" })}</Text>}
        confirmName={revoking?.host ?? ""}
        confirmLabel={t("revoke")}
        onConfirm={async () => {
          if (revoking === null) return;
          try {
            await revoke.mutateAsync(revoking.id);
          } catch (e) {
            // the dialog shows the thrown message: the reader's copy, never the kernel's English
            throw new Error(errorMessage(e));
          }
          toast.success(t("revoked", { host: revoking.host }));
          setRevoking(null);
        }}
      />
    </FormSection>
  );
}

const refused = (error: unknown): boolean =>
  error instanceof ApiClientError && (error.status === 404 || error.status === 403);

/** `sha256:` and the first 12 hex digits of a service's files digest (enough to tell them apart). */
const shortDigest = (d: string): string => {
  const [algo, hex] = d.includes(":") ? (d.split(":", 2) as [string, string]) : ["", d];
  const head = hex.length > 12 ? `${hex.slice(0, 12)}…` : hex;
  return algo === "" ? head : `${algo}:${head}`;
};

/** The host services the device's computer allows, read only, with how to revoke one there. */
function HostServices({ services }: { services: { id: string; digest: string }[] }) {
  const t = useTranslations("devices.approvals");
  return (
    <Subsection title={t("services")}>
      <Stack gap={8}>
        <ItemList
          label={t("services")}
          rows={services.map((s) => ({ id: s.id, title: s.id, code: shortDigest(s.digest) }))}
          empty={t("servicesEmpty")}
        />
        <Text variant="prose" tone="muted">
          {t("servicesNote")}
        </Text>
      </Stack>
    </Subsection>
  );
}

export function DeviceSigningSections({ orgId, device }: { orgId: string; device: Device }) {
  const t = useTranslations("signing");
  if (device.loggedOut)
    return (
      <FormSection title={t("keys")} id="keys">
        <Stack gap={4}>
          <Text>{t("noKeys")}</Text>
          <Text variant="prose">{t("loginHint")}</Text>
        </Stack>
      </FormSection>
    );
  return <ConnectedSigning orgId={orgId} device={device} />;
}
type Removal = { index: number; requests: SigningRequest[]; devices: string[] };
function ConnectedSigning({ orgId, device }: { orgId: string; device: Device }) {
  const id = device.id;
  const t = useTranslations("signing");
  const lang = useLocale() === "zh" ? "zh" : "en";
  const qc = useQueryClient();
  const toast = useToast();
  const failure = useErrorMessage();
  const collected = useRef<SignedApproval[]>([]);
  const [removal, setRemoval] = useState<Removal>();
  const pending = requestsQuery(orgId, id);
  const grants = delegationsQuery(orgId, id);
  const pins = machineKeysQuery(orgId, id);
  const account = signingKeysQuery(orgId);
  const requests = useQuery({
    ...pending,
    retry: false,
    retryOnMount: retryOnMountOf(pending.queryKey),
  });
  const delegations = useQuery({
    ...grants,
    retry: false,
    retryOnMount: retryOnMountOf(grants.queryKey),
  });
  const machine = useQuery({ ...pins, retry: false, retryOnMount: retryOnMountOf(pins.queryKey) });
  const enrolled = useQuery({
    ...account,
    retry: false,
    retryOnMount: retryOnMountOf(account.queryKey),
  });
  const revoke = useAppMutation({
    fn: (grant: string) => revokeDelegation(orgId, id, grant),
    invalidates: () => [grants.queryKey],
    onError: (e) => toast.error(failure(e)),
  });
  // A key is account-wide. Collect a separate assertion for every affected enrollment,
  // excluding the removed credential from each machine's allow-list.
  const prepare = useAppMutation({
    fn: async (target: { key: SigningKey } | { subject: string }) => {
      const key = "key" in target ? target.key : undefined;
      const subject = "subject" in target ? target.subject : target.key.keyId;
      const devices = key?.pinnedDeviceIds ?? [id];
      if (!devices.length) throw new Error("Missing device");
      const list: SigningRequest[] = [];
      for (const deviceId of devices) {
        const m = await qc.fetchQuery({ ...machineKeysQuery(orgId, deviceId), staleTime: 0 });
        const allowCredentials = (enrolled.data?.keys ?? []).flatMap((k) =>
          k.credentialId &&
          k.keyId !== key?.keyId &&
          m.keys.some((p) => p.keyId === k.keyId && p.fingerprint === k.fingerprint)
            ? [{ type: "public-key" as const, id: k.credentialId, keyId: k.keyId }]
            : [],
        );
        if (!m.keysEpoch || !allowCredentials.length) throw new Error("No eligible signing key");
        const text = key
          ? t("removeKey", { key: `${key.clientName} · ${key.fingerprint}` })
          : t("removeConsent", { subject });
        const issuedAt = Date.now();
        const statement = {
          v: 1 as const,
          origin: location.origin,
          deviceId,
          orgId,
          keysEpoch: m.keysEpoch,
          kind: key ? "key-remove" : "machine-consent-remove",
          subject,
          lifetime: "device",
          issuedAt,
          expiresAt: issuedAt + 900000,
          nonce: encode64(crypto.getRandomValues(new Uint8Array(16)).buffer),
          text: { zh: text, en: text },
        };
        list.push({
          id: statement.nonce,
          statement,
          challenge: await statementChallenge(statement),
          allowCredentials,
        });
      }
      return { requests: list, devices };
    },
    invalidates: () => [],
    onSuccess: (prepared) => {
      collected.current = [];
      setRemoval({ ...prepared, index: 0 });
    },
    onError: () => toast.error(t("otherKey")),
  });
  const current = removal?.requests[removal.index];
  const proof = useRef<SignedApproval | null>(null);
  const refresh = useAppMutation({
    fn: async () => {
      const approval = proof.current;
      proof.current = null;
      if (!approval) throw new Error("Missing assertion");
      if (!removal) return;
      const approvals = [...collected.current, approval];
      if (removal.index + 1 < removal.requests.length) {
        collected.current = approvals;
        setRemoval({ ...removal, index: removal.index + 1 });
        return;
      }
      if (approval.statement.kind === "key-remove")
        await removeKey(orgId, approval.statement.subject, approvals);
      else await removeConsent(orgId, id, approval);
      collected.current = [];
      setRemoval(undefined);
    },
    invalidates: () => [
      account.queryKey,
      ...(removal?.devices ?? [id]).map((d) => keys.org(orgId).device(d)),
    ],
  });
  const pendingList = (requests.data?.signingRequests ?? []).filter(
    (r) => r.statement.kind !== "machine-consent" || eligibleConsent(r, machine.data),
  );
  const consent = machine.data?.consent;
  const signed = machine.data?.signedSubjects ?? [];
  const matches = signed.map((subject) => JSON.parse(subject));
  const local = [
    ...(consent?.outsideSandbox === "on" && !matches.some((q) => q.switch === "outside-sandbox")
      ? [{ id: "outside-sandbox", title: t("switch") }]
      : []),
    ...(consent?.hostServices === "on" && !matches.some((q) => q.switch === "host-services")
      ? [{ id: "host-services", title: t("serviceSwitch") }]
      : []),
    ...(consent?.hostServices === "on"
      ? consent.services
          .filter(
            (service) =>
              !matches.some((q) => q.service === service.id && q.digest === service.digest),
          )
          .map((service) => ({
            id: `service:${service.id}`,
            title: `${service.id} · ${shortDigest(service.digest)}`,
          }))
      : []),
  ];
  const error = requests.error ?? delegations.error ?? machine.error ?? enrolled.error;
  return (
    <>
      {pendingList.length > 0 && (
        <FormSection id="signing-requests" title={t("requests")}>
          <Stack gap={16}>
            {pendingList.map((request) => (
              <SigningCard
                embedded
                key={request.id}
                orgId={orgId}
                deviceId={id}
                request={request}
              />
            ))}
          </Stack>
        </FormSection>
      )}
      <FormSection id="keys" title={t("keys")} description={t("keyHint")}>
        {error && <FormError message={failure(error)} />}
        <ItemList
          label={t("keys")}
          empty={t("noKeys")}
          rows={(machine.data?.keys ?? []).map((pin) => {
            const key = enrolled.data?.keys.find(
              (k) => k.keyId === pin.keyId && k.fingerprint === pin.fingerprint,
            );
            return {
              id: pin.keyId,
              title: pin.clientName ?? pin.keyId,
              meta: pin.fingerprint,
              actions: key ? (
                <Button
                  density="dense"
                  disabled={prepare.isPending}
                  onClick={() => prepare.mutate({ key })}
                >
                  {t("remove")}
                </Button>
              ) : null,
            };
          })}
        />
      </FormSection>
      <FormSection id="delegations" title={t("active")}>
        {delegations.data?.delegations.length === 0 ? (
          <Text tone="muted">{t("none")}</Text>
        ) : (
          <ItemList
            label={t("active")}
            empty={t("none")}
            rows={(delegations.data?.delegations ?? []).map((d) => ({
              id: d.id,
              title: d.statement.text?.[lang] ?? d.statement.subject,
              actions: (
                <Button
                  density="dense"
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate(d.id)}
                >
                  {t("revoke")}
                </Button>
              ),
            }))}
          />
        )}
      </FormSection>
      <FormSection id="consents" title={t("consents")}>
        {machine.data && !signed.length && !local.length ? (
          <Text tone="muted">{t("none")}</Text>
        ) : (
          <ItemList
            label={t("consents")}
            empty={t("none")}
            rows={[
              ...signed.map((subject) => {
                const q = JSON.parse(subject);
                return {
                  id: subject,
                  title: [
                    q.switch === "host-services"
                      ? t("serviceSwitch")
                      : q.switch
                        ? t("switch")
                        : null,
                    q.service,
                    q.digest && shortDigest(q.digest),
                  ]
                    .filter(Boolean)
                    .join(" · "),
                  meta: t("approved"),
                  actions: (
                    <Button
                      density="dense"
                      disabled={prepare.isPending}
                      onClick={() => prepare.mutate({ subject })}
                    >
                      {t("remove")}
                    </Button>
                  ),
                };
              }),
              ...local,
            ]}
          />
        )}
      </FormSection>
      {current && (
        <SigningCard
          dialog
          key={current.id}
          orgId={orgId}
          request={current}
          deviceId={removal?.devices[removal.index]}
          submit={(approval) => {
            proof.current = approval;
            return refresh.mutateAsync(undefined);
          }}
          onDismiss={() => {
            collected.current = [];
            setRemoval(undefined);
          }}
        />
      )}
    </>
  );
}
