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
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ApiClientError } from "../lib/api";
import { type Device, type DevicePrivateHost, revokeDevicePrivateHost } from "../lib/devices";
import { retryOnMountOf } from "../lib/query/client";
import { devicePrivateHostsQuery } from "../lib/query/devices";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";
import { FormError } from "./form-error";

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
