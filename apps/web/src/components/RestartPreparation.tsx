"use client";

import {
  Button,
  Checkbox,
  Dialog,
  FormSection,
  formatDateTime,
  Stack,
  Text,
  useNow,
  useTimeZone,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { RestartRetry } from "./RestartRetry";

type Saved = { snapshotId: string; expiresAt: number };
type Check = Saved & { state: "ready" | "tooLate"; checkedAt: number };
type Props = {
  deviceId: string;
  deviceName: string;
  serviceLabel: string;
  progress:
    | { state: "eligible"; count: number }
    | (Saved & { state: "preparing" | "preparationRecorded" });
  // Supplied only by the current page's successful preparation action, never by GET.
  firstSave?: string;
  lastSeen?: string | null;
  busy: boolean;
  disconnected?: boolean;
  onPrepare(): void;
  onRetry?(id: string): void;
  onCheck(id: string): Promise<Check>;
  onAbandon(id: string): void;
};

export function RestartPreparation(props: Props) {
  const t = useTranslations("devices.restartPreparation");
  const { progress, serviceLabel, deviceId, deviceName } = props;
  const consumed = useRef(new Set<string>());
  const consume = useCallback((id: string) => {
    if (consumed.current.has(id)) return false;
    consumed.current.add(id);
    return true;
  }, []);
  useEffect(() => {
    const hide = () => {
      if (props.firstSave) consume(props.firstSave);
    };
    const visibility = () => {
      if (document.hidden) hide();
    };
    visibility();
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [props.firstSave, consume]);
  if (!deviceId || !deviceName.trim() || !serviceLabel.trim()) return null;
  const key = JSON.stringify([deviceId, deviceName, serviceLabel, progress]);
  if (
    progress.state === "eligible" &&
    (!Number.isSafeInteger(progress.count) || progress.count < 1)
  )
    return null;
  return (
    <FormSection id="restart-preparation" title={serviceLabel} key={key}>
      {progress.state === "eligible" ? (
        <Stack gap={12}>
          <Text variant="h3">{t("missing")}</Text>
          <Text variant="prose">{t("summary", { count: progress.count })}</Text>
          <Text variant="small" tone="muted">
            {t("wait")}
          </Text>
          <Button
            variant="primary"
            disabled={props.busy || props.disconnected}
            onClick={props.onPrepare}
          >
            {t("prepare")}
          </Button>
        </Stack>
      ) : (
        <Preparation {...props} consume={consume} progress={progress} />
      )}
    </FormSection>
  );
}

function Preparation({
  progress,
  busy: writing,
  disconnected,
  firstSave,
  lastSeen,
  onCheck,
  onAbandon,
  onRetry,
  deviceId,
  deviceName,
  serviceLabel,
  consume,
}: Props & {
  consume(id: string): boolean;
  progress: Saved & { state: "preparing" | "preparationRecorded" };
}) {
  const t = useTranslations("devices.restartPreparation");
  const busy = writing || disconnected;
  const zone = useTimeZone() ?? "UTC";
  const now = useNow(1000);
  const { snapshotId, expiresAt } = progress;
  const saved = progress.state === "preparationRecorded";
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState<false | true | "conflict">(false);
  const [result, setResult] = useState<Check & { atReceipt: number; received: number }>();
  const [open, setOpen] = useState(false);
  const [checked, setChecked] = useState(false);
  const generation = useRef(0);
  const submitted = useRef(false);
  // A new hello can land between two online polls. A heartbeat can also
  // advance this timestamp. Only withdraw guidance, never infer a reboot
  // or discard an open abandonment dialog from a change here.
  const seen = useRef(lastSeen);
  useLayoutEffect(() => {
    if (seen.current === lastSeen) return;
    seen.current = lastSeen;
    generation.current++;
    setResult(undefined);
    setChecking(false);
  }, [lastSeen]);
  const expired = !snapshotId || !Number.isSafeInteger(expiresAt) || now >= expiresAt;
  const clear = useCallback(() => {
    generation.current++;
    setResult(undefined);
    setChecking(false);
    setChecked(false);
    setOpen(false);
  }, []);
  useEffect(() => {
    const hide = () => {
      if (document.hidden) clear();
    };
    window.addEventListener("pagehide", clear);
    document.addEventListener("visibilitychange", hide);
    return () => {
      generation.current++;
      window.removeEventListener("pagehide", clear);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [clear]);
  const check = useCallback(async () => {
    if (!saved || busy || checking || expired || open || document.hidden) return;
    const request = ++generation.current;
    const start = performance.now();
    setResult(undefined);
    setChecking(true);
    setFailure(false);
    try {
      const response = await onCheck(snapshotId);
      if (request !== generation.current) return;
      const received = Date.now();
      const atReceipt = performance.now();
      if (
        response.checkedAt > received ||
        received - response.checkedAt >= 60000 ||
        atReceipt - start >= 60000 ||
        atReceipt < start ||
        response.snapshotId !== snapshotId ||
        response.expiresAt !== expiresAt ||
        !Number.isSafeInteger(response.checkedAt) ||
        response.checkedAt >= expiresAt
      ) {
        setFailure(true);
        return;
      }
      setResult({
        ...response,
        atReceipt,
        received: Math.max(received, response.checkedAt + (atReceipt - start)),
      });
    } catch (error) {
      if (request === generation.current)
        setFailure(
          error && typeof error === "object" && "status" in error && error.status === 409
            ? "conflict"
            : true,
        );
    } finally {
      if (request === generation.current) setChecking(false);
    }
  }, [saved, busy, checking, expired, open, onCheck, snapshotId, expiresAt]);
  useEffect(() => {
    if (!saved || busy || !snapshotId || firstSave !== snapshotId) return;
    // Defer until the mount survives effect cleanup in strict mode.
    let active = true;
    queueMicrotask(() => {
      if (!active || !consume(snapshotId)) return;
      void check();
    });
    return () => {
      active = false;
    };
  }, [firstSave, snapshotId, saved, busy, check, consume]);
  if (expired)
    return (
      <Stack gap={12}>
        <div role="status" aria-label={serviceLabel}>
          <Text variant="prose">{t("expired")}</Text>
        </div>
      </Stack>
    );
  const at = new Date(expiresAt);
  const elapsed = result ? performance.now() - result.atReceipt : 0;
  const current = result ? Math.max(now, result.received + elapsed) : now;
  const tooLate = result?.state === "tooLate" || expiresAt - current < 3600000;
  const ready =
    saved &&
    !tooLate &&
    !busy &&
    !open &&
    result?.state === "ready" &&
    elapsed >= 0 &&
    current - result.checkedAt < 60000;
  let title = saved ? t("saved") : t("preparing");
  let explanation = saved ? t("checkHint") : t("wait");
  if (ready) {
    title = t("verified");
    explanation = t("instructions", { device: deviceName });
  } else if (tooLate) {
    explanation = t("tooLate");
  }
  return (
    <Stack gap={12}>
      <div role="status" aria-label={serviceLabel}>
        <Stack gap={12}>
          <Text variant="h3">{title}</Text>
          <Text variant="prose">{explanation}</Text>
          {ready && (
            <Text variant="small" tone="muted" pre>
              {deviceId}
            </Text>
          )}
          <Text variant="small" tone="muted">
            {t("deadline", { date: formatDateTime(at, "full", zone), zone })}
          </Text>
          {failure && (
            <>
              <Text tone="warn">{t("failure")}</Text>
              {failure === "conflict" && (
                <Text variant="small" tone="muted">
                  {t("reconnectHelp")}
                </Text>
              )}
            </>
          )}
        </Stack>
      </div>
      {!saved && onRetry && !disconnected && !open && !tooLate && (
        <RestartRetry busy={writing} onRetry={() => onRetry(snapshotId)} />
      )}
      {saved && !ready && !tooLate && (
        <Button variant="primary" disabled={busy || checking} onClick={() => void check()}>
          {t("check")}
        </Button>
      )}
      <Button
        variant="ghost"
        disabled={writing || checking}
        onClick={() => {
          clear();
          submitted.current = false;
          setOpen(true);
        }}
      >
        {t("abandon")}
      </Button>
      {open && (
        <Dialog
          open
          initialFocus="cancel"
          onOpenChange={(value) => {
            if (!value) clear();
          }}
          title={t("question")}
          footer={
            <>
              <Button variant="ghost" onClick={clear}>
                {t("keep")}
              </Button>
              <Button
                variant="danger"
                disabled={!checked || writing}
                onClick={() => {
                  if (!checked || submitted.current || writing || Date.now() >= expiresAt) return;
                  submitted.current = true;
                  clear();
                  onAbandon(snapshotId);
                }}
              >
                {t("confirm")}
              </Button>
            </>
          }
        >
          <Stack gap={16}>
            <Text variant="small" tone="muted" pre>
              {t("identity", { device: deviceName, service: serviceLabel })}
            </Text>
            <Text variant="small" tone="muted" pre>
              {deviceId}
            </Text>
            <Text variant="prose">{t("effect")}</Text>
            <Text variant="prose">{t("risk")}</Text>
            <Checkbox checked={checked} onChange={setChecked} label={t("acknowledge")} />
          </Stack>
        </Dialog>
      )}
    </Stack>
  );
}
