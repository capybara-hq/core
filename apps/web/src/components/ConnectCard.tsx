"use client";

import { Button, ConnectBlock, Stack, Text, useToast } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { useRouter } from "../i18n/navigation";
import { isOAuthCodeConnector, useStartConnect } from "../lib/connect";
import { connectorQuery } from "../lib/query/conversation";
import type { ConnectItem } from "../lib/timeline";
import { useErrorMessage } from "../lib/use-error-message";
import { useSession } from "./shell/session";

/** Personal connections anchor where a static credential can be entered. */
export const connectionHref = (connectorId: string) =>
  `/account/connections#connector-${encodeURIComponent(connectorId)}`;

/**
 * Connects a connector for the viewer from where they are: an OAuth connector starts its
 * authorization (coming back to this page), any other goes to the personal connections page to
 * enter its credentials. `busy` names the connector whose connect is under way.
 */
export function useConnectConnector(orgId: string): {
  connect(connectorId: string): Promise<void>;
  busy: string | null;
} {
  const router = useRouter();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const { start } = useStartConnect(orgId);
  const [busy, setBusy] = useState<string | null>(null);
  const qc = useQueryClient();

  async function connect(connectorId: string) {
    setBusy(connectorId);
    try {
      const app = await qc.fetchQuery(connectorQuery(orgId, connectorId));
      if (isOAuthCodeConnector(app.auth)) await start(connectorId);
      else router.push(connectionHref(connectorId));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }
  return { connect, busy };
}

/** A local dismissal follows this viewer and event through transcript remounts and OAuth. */
export function useConnectionDismissal(orgId: string, requestId: string) {
  const { me } = useSession();
  const key = `capybara.dismissConnection.${me.account.id}.${orgId}.${requestId}`;
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => {
    try {
      if (window.sessionStorage.getItem(key) === "1") setDismissed(key);
    } catch {
      // Storage can be disabled. The current card still responds to dismissal.
    }
  }, [key]);
  function dismiss() {
    setDismissed(key);
    try {
      window.sessionStorage.setItem(key, "1");
    } catch {
      // Keep the in-memory dismissal.
    }
  }
  return { dismissed: dismissed === key, dismiss };
}

/** The latest connection request stays actionable independently of the run's state. */
export function ConnectCard({
  orgId,
  item,
  onPrepare,
}: {
  orgId: string;
  item: ConnectItem;
  onPrepare?(text: string): boolean;
}) {
  const toast = useToast();
  const t = useTranslations("connect");
  const { connect, busy } = useConnectConnector(orgId);
  const { dismissed, dismiss } = useConnectionDismissal(orgId, item.requestId);
  const detail = useQuery({
    ...connectorQuery(orgId, item.connectorId),
    // The failure prompting this card may be newer than a cached connected status.
    refetchOnMount: "always",
    enabled: !dismissed,
  });
  const app = detail.data;
  const unavailable =
    detail.error?.status === 403 ||
    detail.error?.status === 404 ||
    app?.status === "disabled" ||
    app?.setup === "needs_config" ||
    (app !== undefined && app.credential.ownership !== "personal");
  // Stored credentials alone do not prove consent to a changed destination.
  const connected = !item.reconnect && detail.isSuccess && app?.credential.status === "connected";
  const label = { connector: item.connectorName };
  // Avoid offering OAuth briefly for a connected account during the first status check.
  if (dismissed || (!detail.isFetchedAfterMount && detail.isFetching)) return null;
  return (
    <div data-role="connect" data-connector-id={item.connectorId}>
      {unavailable || connected ? (
        <Stack direction="row" gap={8} align="center" wrap>
          <Text variant="small" tone="muted">
            {t(unavailable ? "unavailable" : "connected", label)}
          </Text>
          {!unavailable && onPrepare && (
            <Button
              variant="ghost"
              density="dense"
              onClick={() => {
                if (!onPrepare(t("followUp", label))) toast.error(t("keepDraft"));
              }}
            >
              {t("prepareRetry")}
            </Button>
          )}
        </Stack>
      ) : (
        <ConnectBlock
          service={item.connectorName}
          reason={t(item.reconnect ? "reconnectDescription" : "description", label)}
          busy={busy === item.connectorId}
          onConnect={() => void connect(item.connectorId)}
          dismiss={{ label: t("dismiss"), onDismiss: dismiss }}
        />
      )}
    </div>
  );
}
