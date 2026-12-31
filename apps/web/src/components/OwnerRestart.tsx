"use client";
import { Button, FormSection, Stack, Text } from "@capybara-hq/design";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useLayoutEffect, useRef, useState } from "react";
import { retryOnMountOf } from "../lib/query/client";
import { deviceQuery } from "../lib/query/devices";
import {
  type RestartReview,
  type RestartStatus,
  restartActions,
  restartStatusQuery,
  restartService as service,
} from "../lib/query/local-restart";
import { useAppMutation } from "../lib/query/mutation";
import { meQuery } from "../lib/query/shell";
import type { Me } from "../lib/session";
import { RestartPreparation } from "./RestartPreparation";
import { RestartRetry } from "./RestartRetry";
import { RestartReviewDialog } from "./RestartReviewDialog";

type Props = {
  diagnosticOnly?: boolean;
  binding: string;
  orgId: string;
  deviceId: string;
  deviceName: string;
  serviceName: (id: string) => string;
};
type Write =
  | { kind: "prepare" | "review" }
  | { kind: "recheck"; id: string; phase: "prepare" | "observe" }
  | { kind: "abandon" | "confirm" | "cancel"; id: string };

export function OwnerRestart(props: Props) {
  const me = useQuery({ ...meQuery(), enabled: false });
  const device = useQuery({ ...deviceQuery(props.orgId, props.deviceId), enabled: false });
  if (!me.isSuccess || me.data.via !== "session" || me.data.currentOrgId !== props.orgId)
    return null;
  const accountId = me.data.account.id;
  if (props.diagnosticOnly) return <Diagnostic {...props} accountId={accountId} />;
  const online = device.isSuccess && device.data.device.online === true;
  return (
    <Flow
      {...props}
      online={online}
      lastSeen={device.data?.device.machine?.lastSeenAt ?? null}
      key={JSON.stringify([accountId, online])}
      accountId={accountId}
    />
  );
}

function Flow({
  binding,
  orgId,
  deviceId,
  deviceName,
  online,
  lastSeen,
  serviceName,
  accountId,
}: Props & { accountId: string; lastSeen: string | null; online: boolean }) {
  const client = useQueryClient();
  function current() {
    const session = client.getQueryState<Me>(meQuery().queryKey);
    return (
      session?.status === "success" &&
      session.data?.via === "session" &&
      session.data.currentOrgId === orgId &&
      session.data.account.id === accountId
    );
  }
  const t = useTranslations("devices.restartFlow");
  const pending = useRef<AbortController | null>(null);
  function actions(started: number) {
    assertActive(started);
    pending.current ??= new AbortController();
    return restartActions(orgId, deviceId, pending.current.signal);
  }
  const query = restartStatusQuery(orgId, deviceId, accountId, binding);
  const [firstSave, setFirstSave] = useState<string>();
  const [review, setReview] = useState<{ snapshotId: string; value: RestartReview }>();
  const [failed, setFailed] = useState(false);
  const [confirming, setConfirming] = useState<string>();
  const [visit, setVisit] = useState(0);
  const generation = useRef(0);
  const submitting = useRef(false);
  const status = useRecoveryStatus(query);
  const progress = status.isSuccess ? status.data : undefined;
  const snapshotId = progress && "snapshotId" in progress ? progress.snapshotId : undefined;
  // Observe the existing platform read only during an active recovery.
  // A reconnect never creates readiness or restores a previous review.
  useQuery({
    ...deviceQuery(orgId, deviceId),
    enabled: !!snapshotId,
    refetchOnMount: false,
    refetchInterval: 10000,
    retry: false,
  });
  useLayoutEffect(() => {
    if (
      !progress ||
      !(progress.state === "preparing" || progress.state === "preparationRecorded") ||
      firstSave !== snapshotId
    )
      setFirstSave(undefined);
    if (progress?.state !== "observationRecorded" || review?.snapshotId !== snapshotId)
      setReview(undefined);
  }, [progress, firstSave, snapshotId, review]);
  useLayoutEffect(() => {
    const revoke = () => {
      generation.current++;
      pending.current?.abort();
      pending.current = null;
    };
    const leave = () => {
      revoke();
      setVisit(generation.current);
      setFirstSave(undefined);
      setReview(undefined);
    };
    const hide = () => {
      if (document.hidden) leave();
    };
    const unsubscribe = onlineManager.subscribe((connected) => {
      if (!connected) leave();
    });
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", hide);
    return () => {
      revoke();
      unsubscribe();
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", hide);
    };
  }, []);
  // A paused mutation may run after navigation. Bind both the click and
  // dispatch to the visible owner page, including its connection lifetime.
  function ticket() {
    return onlineManager.isOnline() && current() && !document.hidden ? generation.current : -1;
  }
  function assertActive(started: number) {
    if (started < 0 || started !== ticket()) throw Error("Inactive owner");
  }
  const check = useAppMutation({
    fn: async ({ id, started }: { id: string; started: number }) => {
      const value = await actions(started).check(id);
      assertActive(started);
      return value;
    },
    invalidates: () => [],
  });
  const write = useAppMutation({
    fn: async ({ action, started }: { action: Write; started: number }) => {
      const api = actions(started);
      switch (action.kind) {
        case "recheck":
          return api.recheck(action.id, action.phase);
        case "prepare":
          return api.prepare();
        case "review":
          return api.review();
        case "confirm":
          return api.confirm(action.id);
        case "cancel":
          return api.cancel(action.id);
        case "abandon":
          return api.abandon(action.id);
      }
    },
    invalidates: () => [query.queryKey],
  });
  async function send(action: Write) {
    if (submitting.current || document.hidden || !current()) return;
    submitting.current = true;
    const started = ticket();
    setReview(undefined);
    setFirstSave(undefined);
    setFailed(false);
    try {
      const result = await write.mutateAsync({ action, started });
      if (started !== generation.current || document.hidden || !current() || !result) return;
      if ("reviewId" in result) {
        if (
          !snapshotId ||
          result.deviceId !== deviceId ||
          result.service !== service ||
          result.deviceName !== deviceName
        ) {
          setFailed(true);
          return;
        }
        setReview({ snapshotId, value: result });
      } else if (result.state === "preparing") setFirstSave(result.snapshotId);
      else setConfirming(snapshotId);
    } catch {
      if (started === generation.current) setFailed(true);
      void status.refetch();
    } finally {
      submitting.current = false;
    }
  }
  async function refresh() {
    void client.invalidateQueries({
      queryKey: deviceQuery(orgId, deviceId).queryKey,
      exact: true,
    });
    const latest = await status.refetch();
    if (latest.isSuccess && current()) setFailed(false);
  }
  const serviceLabel = serviceName(service);

  if (status.isError)
    return <Unavailable code={status.error.status} serviceLabel={serviceLabel} refresh={refresh} />;
  if (!progress || progress.state === "none") return null;
  if (progress.state === "commandBlocked")
    return <CommandNotice status={status} serviceLabel={serviceLabel} />;
  const busy = write.isPending;
  const checking =
    progress.state === "observationRecorded" && !!snapshotId && confirming === snapshotId;
  const observed = progress.state === "observationRecorded";
  const canReview = observed && online && !checking;
  const preparation =
    progress.state === "eligible" ||
    progress.state === "preparationRecorded" ||
    progress.state === "preparing";
  return (
    <>
      {preparation ? (
        <RestartPreparation
          key={visit}
          lastSeen={lastSeen}
          deviceId={deviceId}
          deviceName={deviceName}
          serviceLabel={serviceLabel}
          progress={progress}
          {...(firstSave ? { firstSave } : {})}
          busy={busy}
          disconnected={!online}
          onRetry={(id) => void send({ kind: "recheck", id, phase: "prepare" })}
          onPrepare={() => void send({ kind: "prepare" })}
          onCheck={(id) => {
            setFirstSave(undefined);
            setFailed(false);
            return check.mutateAsync({ id, started: ticket() });
          }}
          onAbandon={(id) => void send({ kind: "abandon", id })}
        />
      ) : (
        <FormSection id="restart-progress" title={serviceLabel}>
          <Stack gap={12}>
            <div role="status">
              <Text variant="prose">{t(checking ? "confirming" : progress.state)}</Text>
            </div>
            <ObservationRetry
              progress={progress}
              enabled={online && !checking && !review}
              failed={failed}
              busy={busy}
              send={send}
            />
            {checking && (
              <Button
                disabled={busy || status.isFetching}
                onClick={async () => {
                  const latest = await status.refetch();
                  if (latest.isSuccess) setConfirming(undefined);
                }}
              >
                {t("refresh")}
              </Button>
            )}
            {canReview && (
              <Button disabled={busy} onClick={() => void send({ kind: "review" })}>
                {t("review")}
              </Button>
            )}
          </Stack>
        </FormSection>
      )}
      {(!online || failed) && (
        <FormSection id="restart-notice" title={t("notice")}>
          <Stack gap={12}>
            <Text tone="warn">{t(online ? "failed" : "offline")}</Text>
            <Button disabled={busy} onClick={() => void refresh()}>
              {t("refresh")}
            </Button>
          </Stack>
        </FormSection>
      )}
      {canReview && review && review.snapshotId === snapshotId && (
        <RestartReviewDialog
          review={review.value}
          serviceName={serviceName}
          onCancel={(id) => void send({ kind: "cancel", id })}
          onConfirm={(id) => void send({ kind: "confirm", id })}
        />
      )}
    </>
  );
}

function ObservationRetry({
  progress,
  enabled,
  failed,
  busy,
  send,
}: {
  progress: RestartStatus;
  enabled: boolean;
  failed: boolean;
  busy: boolean;
  send: (action: Write) => Promise<void>;
}) {
  if (!enabled || !("snapshotId" in progress)) return null;
  const { state, snapshotId } = progress;
  if (
    state !== "observationNeeded" &&
    state !== "awaitingObservation" &&
    !(state === "observationRecorded" && failed)
  )
    return null;
  return (
    <RestartRetry
      key={JSON.stringify([snapshotId, state])}
      immediate={state === "observationNeeded"}
      busy={busy}
      onRetry={() => void send({ kind: "recheck", id: snapshotId, phase: "observe" })}
    />
  );
}

function useRecoveryStatus(query: ReturnType<typeof restartStatusQuery>, diagnosticOnly = false) {
  return useQuery({
    ...query,
    retryOnMount: retryOnMountOf(query.queryKey),
    gcTime: 0,
    retry: false,
    refetchInterval: ({ state: { data } }) => {
      if (
        diagnosticOnly ||
        !data ||
        data.state === "none" ||
        data.state === "commandBlocked" ||
        data.state === "unresolved" ||
        data.state === "eligible"
      )
        return false;
      return 10000;
    },
  });
}

// Older work allows a status explanation only. Never mount the action
// components, even if the server has a saved attempt or returns eligible.
function Diagnostic({
  orgId,
  deviceId,
  accountId,
  binding,
  serviceName,
}: Props & { accountId: string }) {
  const status = useRecoveryStatus(restartStatusQuery(orgId, deviceId, accountId, binding), true);
  if (!status.isSuccess || status.data.state !== "commandBlocked") return null;
  return <CommandNotice status={status} serviceLabel={serviceName(service)} />;
}

function CommandNotice({
  serviceLabel,
  status,
}: {
  serviceLabel: string;
  status: ReturnType<typeof useRecoveryStatus>;
}) {
  const t = useTranslations("devices.restartFlow");
  return (
    <FormSection title={serviceLabel} id="restart-command-blocked">
      <Stack gap={12}>
        <Text variant="prose">{t("commandBlocked")}</Text>
        <Button disabled={status.isFetching} onClick={() => void status.refetch()}>
          {t("refresh")}
        </Button>
      </Stack>
    </FormSection>
  );
}

function Unavailable({
  code,
  serviceLabel,
  refresh,
}: {
  code: number;
  serviceLabel: string;
  refresh: () => Promise<void>;
}) {
  const t = useTranslations("devices.restartFlow");

  if (code === 403 || code === 404) return null;
  return (
    <FormSection title={serviceLabel} id="restart-unavailable">
      <Stack gap={12}>
        <Text tone="warn">{t("failed")}</Text>
        <Button onClick={() => void refresh()}>{t("refresh")}</Button>
      </Stack>
    </FormSection>
  );
}
