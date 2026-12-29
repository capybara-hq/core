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
  function renderBody() {
    if (read.isError && items === undefined) {
      return (
        <Stack gap={8}>
          <FormError message={t("loadFailed")} />
          <div>
            <Button density="dense" onClick={() => void read.refetch()}>
              {t("retry")}
            </Button>
          </div>
        </Stack>
      );
    }
    if (items === undefined) return null;
    return (
      <Subsection title={t("label")}>
        {items.length === 0 ? (
          <Text tone="muted">{t("empty")}</Text>
        ) : (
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
          />
        )}
      </Subsection>
    );
  }

  return (
    <FormSection
      id="approvals"
      title={t("title")}
      description={t("description")}
      {...(items === undefined && !read.isError
        ? { loading: { items: [{ lines: 2, buttons: 1 }] } }
        : {})}
    >
      {renderBody()}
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
