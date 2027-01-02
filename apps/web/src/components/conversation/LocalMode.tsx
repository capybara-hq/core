"use client";
import {
  Button,
  type ComposerSelection,
  type ComposerSelectionResult,
  Dialog,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiClientError } from "../../lib/api";
import type { TargetDeviceOptions } from "../../lib/conversation-targets";
import { type Conversation, type LocalLaunch, setLocalMode } from "../../lib/conversations";
import { conversationQuery } from "../../lib/query/conversation";
import { useAppMutation } from "../../lib/query/mutation";
import { conversationTargetsQuery } from "../../lib/query/targets";
import { useErrorMessage } from "../../lib/use-error-message";
import { serviceMessage } from "./LocalServiceNotice";

export function LaunchReview({
  launch,
  name,
  confirm,
  cancel,
  switching = false,
  sending = false,
  label,
  full,
  restart = false,
}: {
  launch: LocalLaunch;
  name: string;
  confirm: () => void;
  cancel: () => void;
  switching?: boolean;
  sending?: boolean;
  label: string;
  full: boolean;
  restart?: boolean;
}) {
  const t = useTranslations("owner");
  const root =
    launch.root === `~/.capybara/workspace/${launch.deviceId}`
      ? "~/.capybara/workspace/…"
      : launch.root;
  let titleKey: "resumeMode" | "switchMode" | "launch" = "launch";
  if (sending) titleKey = "resumeMode";
  else if (switching) titleKey = "switchMode";
  return (
    <Dialog
      open
      title={t(titleKey)}
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
      footer={
        <>
          <Button variant="ghost" onClick={cancel}>
            {t("cancel")}
          </Button>
          <Button variant="primary" onClick={confirm}>
            {t(sending ? "confirmSend" : "confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={8}>
        <Text>
          {name === launch.deviceId
            ? t("yourDevice", { device: launch.deviceId.slice(0, 8) })
            : t("identity", { device: name, id: launch.deviceId.slice(0, 8) })}
        </Text>
        <Text>
          {t("launchScope", {
            agent: launch.agent,
            mode: label,
            root,
          })}
        </Text>
        {full && (
          <Text variant="prose" tone="warn">
            {t("yolo")}
          </Text>
        )}
        {restart && <Text variant="prose">{t("restartSession")}</Text>}
      </Stack>
    </Dialog>
  );
}

type Option = TargetDeviceOptions["modes"][number];
type Selector = NonNullable<ComposerSelection["mode"]>;
type Switch = LocalLaunch & { expectedRevision: number };

function projected(option: Option) {
  const p = option.policy;
  if (
    !p ||
    !["read-only", "ask", "edits", "auto", "full"].includes(p.tier) ||
    typeof p.restarts !== "boolean" ||
    typeof p.requiresOwnerReview !== "boolean" ||
    typeof p.canSwitch !== "boolean"
  )
    return undefined;
  return p;
}

function canSwitch(option: Option, agent: string) {
  return (
    projected(option)?.canSwitch === true &&
    option.launch?.agent === agent &&
    option.launch.mode === option.id
  );
}

type Review = {
  sending: boolean;
  choice: Option;
  scope: { scopeKey: string };
  previous: string | undefined;
  launch: Switch;
  resolve(accepted: boolean): void;
};

function isDeviceReady(
  managed: boolean,
  device: TargetDeviceOptions | undefined,
  isError: boolean,
  revision: number | undefined,
): boolean {
  return (
    managed &&
    device !== undefined &&
    (device.serviceState === "not_started" || (!device.serviceState && device.ready !== false)) &&
    !device.restarting &&
    !isError &&
    revision !== undefined &&
    Number.isSafeInteger(revision) &&
    revision >= 0
  );
}

function isReviewStillValid(
  ask: Review | undefined,
  ready: boolean,
  device: TargetDeviceOptions | undefined,
  scope: { scopeKey: string },
  archived: string | undefined,
  unconfirmed: string | undefined,
  current: string | undefined,
  revision: number | undefined,
): Review | undefined {
  if (!ask || !ready || !device) return undefined;
  if (!device.modes.includes(ask.choice) || ask.scope !== scope) return undefined;
  if (ask.sending && (archived !== ask.choice.id || unconfirmed !== archived)) return undefined;
  if (ask.previous !== (current ?? unconfirmed)) return undefined;
  if (ask.launch.expectedRevision !== revision) return undefined;
  return ask;
}

function isPostSendConsistent(
  fresh: Conversation["external"] | undefined,
  available: TargetDeviceOptions | undefined,
  revision: number,
  mode: string,
  choice: Option,
): boolean {
  return (
    fresh?.modeRevision === revision + 1 &&
    fresh.mode === mode &&
    fresh.unconfirmedMode === undefined &&
    fresh.archivedMode === undefined &&
    Boolean(available?.modes.includes(choice)) &&
    available?.ready !== false &&
    !available?.restarting
  );
}

function buildModeSelector(params: {
  managed: boolean;
  agent: string | undefined;
  current: string | undefined;
  unconfirmed: string | undefined;
  device: TargetDeviceOptions | undefined;
  ready: boolean;
  status: string;
  unavailableTag: string;
  locale: "zh" | "en";
  t: ReturnType<typeof useTranslations<"owner">>;
  chat: ReturnType<typeof useTranslations<"chat">>;
  onSelect: (mode: string) => Promise<ComposerSelectionResult>;
}): Selector | undefined {
  const { managed, agent, current, unconfirmed, device, ready, status, unavailableTag, locale } =
    params;
  if (!managed || !agent) return undefined;
  if (current === undefined && unconfirmed === undefined && !device?.modes.length) return undefined;
  const reason = serviceMessage(device);
  const disabledReason = reason ? params.chat(reason) : params.t("waiting");
  return {
    kind: "session",
    label: params.chat("pickMode"),
    selectedId: current ?? null,
    selectedLabel: status,
    unavailableReason: unavailableTag,
    ...(current !== undefined && {
      hint: { keys: ["⇧", "Tab"], text: params.chat("permission.modeSwitch") },
    }),
    ...(!ready ? { disabledReason } : {}),
    options: (device?.modes ?? []).map((option) => {
      const policy = projected(option);
      return {
        id: option.id,
        label: option.label[locale],
        ...(policy ? { policy, tierLabel: params.chat(`modeTier.${policy.tier}`) } : {}),
        ...(unconfirmed !== undefined &&
          policy?.requiresOwnerReview && { detail: params.t("yolo") }),
        ...(!canSwitch(option, agent) ? { disabledReason: unavailableTag } : {}),
      };
    }),
    onSelect: params.onSelect,
  };
}

/** One target read supplies both the locked model and the live mode of the owner's session. */
export function useLocalMode(
  orgId: string,
  id: string,
  conversation: Conversation | undefined,
  accountId: string,
  deviceName: string | undefined,
) {
  const t = useTranslations("owner");
  const chat = useTranslations("chat");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const message = useErrorMessage();
  const toast = useToast();
  const qc = useQueryClient();
  const external = conversation?.external;
  const owner = !conversation?.localReadOnly && conversation?.accountId === accountId;
  const deviceId = conversation?.deviceId;
  const agent = external?.targetKey;
  const revision = external?.modeRevision;
  const unconfirmed = external?.unconfirmedMode;
  const archived = external?.archivedMode;
  const current = unconfirmed === undefined ? external?.mode : undefined;
  const root = conversation?.project?.path ?? `~/.capybara/workspace/${deviceId}`;
  const managed = owner && external?.extension === "local-agents" && !!deviceId;
  const row = conversationQuery(orgId, id);
  const targets = conversationTargetsQuery(orgId);
  const read = useQuery({
    ...targets,
    enabled: owner && !!deviceId && !!external,
    refetchInterval: managed ? 10000 : false,
  });
  const deviceOf = (data: typeof read.data) =>
    owner
      ? data?.targets
          .find((x) => x.extension === external?.extension && x.target.key === agent)
          ?.target.devices.find((d) => d.deviceId === deviceId)
      : undefined;
  const device = deviceOf(read.data);
  const scopeKey = JSON.stringify([
    orgId,
    id,
    accountId,
    owner,
    external?.extension,
    agent,
    deviceId,
    root,
  ]);
  const scope = useMemo(() => ({ scopeKey }), [scopeKey]);
  const active = useRef<typeof scope | null>(null);
  const [ask, setAsk] = useState<Review>();
  const ready = isDeviceReady(managed, device, read.isError, revision);
  const reviewing = isReviewStillValid(
    ask,
    ready,
    device,
    scope,
    archived,
    unconfirmed,
    current,
    revision,
  );
  useLayoutEffect(() => {
    active.current = scope;
    return () => {
      active.current = null;
    };
  }, [scope]);
  useLayoutEffect(() => {
    if (ask && !reviewing) {
      ask.resolve(false);
      setAsk(undefined);
    }
    return () => ask?.resolve(false);
  }, [ask, reviewing]);

  const write = useAppMutation({
    fn: (launch: Switch) => setLocalMode(orgId, id, launch),
    invalidates: () => [],
  });

  function isCacheFresh(): boolean {
    return (
      qc.getQueryData(targets.queryKey) === read.data &&
      qc.getQueryData(row.queryKey) === conversation &&
      qc.getQueryState(targets.queryKey)?.status === "success" &&
      qc.getQueryState(row.queryKey)?.status === "success"
    );
  }

  function sameTargetFor(originalRow: unknown) {
    const cached = qc.getQueryData<Conversation>(row.queryKey);
    return (
      Boolean(originalRow) &&
      qc.getQueryCache().find(row) === originalRow &&
      cached?.accountId === accountId &&
      cached.deviceId === deviceId &&
      cached.external?.extension === external?.extension &&
      cached.external?.targetKey === agent &&
      cached.project?.path === conversation?.project?.path
    );
  }

  async function refreshAfterWrite(
    sameTarget: () => boolean,
  ): Promise<ComposerSelectionResult | null> {
    try {
      await Promise.all(
        [row, targets].map((q) => qc.cancelQueries({ queryKey: q.queryKey, exact: true })),
      );
      if (!sameTarget()) return { status: "cancelled" };
      await Promise.all([
        qc.fetchQuery({ ...row, staleTime: 0 }),
        qc.fetchQuery({ ...targets, staleTime: 0 }),
      ]);
      return null;
    } catch (error) {
      if (active.current !== scope) return { status: "cancelled" };
      return { status: "failed", message: message(error) };
    }
  }

  async function executeWrite(
    launch: Switch,
    sameTarget: () => boolean,
  ): Promise<{ conflict: boolean } | ComposerSelectionResult> {
    try {
      await write.mutateAsync(launch);
      return { conflict: false };
    } catch (error) {
      if (!sameTarget()) return { status: "cancelled" };
      if (!(error instanceof ApiClientError) || error.status !== 409) {
        void qc.invalidateQueries({ queryKey: row.queryKey, exact: true });
        if (active.current !== scope) return { status: "cancelled" };
        return { status: "failed", message: message(error) };
      }
      return { conflict: true };
    }
  }

  async function select(mode: string, sending = false): Promise<ComposerSelectionResult> {
    const choice = device?.modes.find((o) => o.id === mode);
    const policy = choice && projected(choice);
    const valid =
      ready &&
      Boolean(agent) &&
      Boolean(choice) &&
      Boolean(policy) &&
      current !== mode &&
      active.current === scope &&
      !write.isPending;
    if (!valid || !agent || !choice || !policy || !canSwitch(choice, agent))
      return { status: "cancelled" };
    const launch = {
      deviceId: deviceId as string,
      agent,
      root,
      mode,
      expectedRevision: revision as number,
    };
    // An explicit selection replaces a withdrawn choice. Archived draft sends and
    // changes to an active session retain their separate launch review.
    const reconfirming = unconfirmed !== undefined && archived === undefined && !sending;
    if (!reconfirming && (sending || policy.restarts || policy.requiresOwnerReview)) {
      const accepted = await new Promise<boolean>((resolve) =>
        setAsk({ sending, choice, launch, resolve, scope, previous: current ?? unconfirmed }),
      );
      if (!accepted) return { status: "cancelled" };
    }
    // A poll may have finished between the click and the dialog closing. Structural sharing
    // preserves identical choices. A changed projection always needs a new decision.
    if (active.current !== scope) return { status: "cancelled" };
    if (!isCacheFresh()) return { status: "failed", message: t("stale") };
    // A remount owns a new UI, but the original cache may still show the old authorization.
    // Session reset clears the query object. Never refresh a replacement account or device.
    const originalRow = qc.getQueryCache().find(row);
    const sameTarget = () => sameTargetFor(originalRow);
    const writeOutcome = await executeWrite(launch, sameTarget);
    if ("status" in writeOutcome) return writeOutcome;
    if (!sameTarget()) return { status: "cancelled" };
    // A 409 can mean a committed switch still stopping its previous tree. Never retry the
    // mutation or join reads started before the server made its decision.
    const refreshResult = await refreshAfterWrite(sameTarget);
    if (refreshResult) return refreshResult;
    if (active.current !== scope) return { status: "cancelled" };
    if (writeOutcome.conflict) return { status: "failed", message: t("waiting") };
    if (sending) {
      const fresh = qc.getQueryData<Conversation>(row.queryKey)?.external;
      const available = deviceOf(qc.getQueryData(targets.queryKey));
      if (
        !sameTarget() ||
        !isPostSendConsistent(fresh, available, revision as number, mode, choice)
      )
        return { status: "failed", message: t("stale") };
    } else if (policy.restarts) toast.success(t("next"));
    return { status: "applied" };
  }
  const unavailableTag = t("modeUnavailableTag");
  async function confirmArchivedMode() {
    const canConfirm =
      Boolean(archived) &&
      archived === unconfirmed &&
      revision !== undefined &&
      Boolean(agent) &&
      Boolean(device?.modes.some((o) => o.id === archived && canSwitch(o, agent as string))) &&
      ready;
    if (!canConfirm || !archived || revision === undefined) {
      toast.error(ready ? t("modeUnavailable") : t("waiting"));
      return;
    }
    const result = await select(archived, true);
    if (result.status === "failed") toast.error(result.message);
    if (result.status === "applied") return revision + 1;
  }
  const confirmSend = managed && archived !== undefined ? confirmArchivedMode : undefined;
  const status =
    unconfirmed === undefined
      ? (current ?? chat("pickMode"))
      : t("unconfirmedMode", {
          mode: device?.modes.find((o) => o.id === unconfirmed)?.label[locale] ?? unconfirmed,
        });
  const mode = buildModeSelector({
    managed,
    agent,
    current,
    unconfirmed,
    device,
    ready,
    status,
    unavailableTag,
    locale,
    t,
    chat,
    onSelect: select,
  });
  function finish(accept: boolean) {
    reviewing?.resolve(accept);
    setAsk(undefined);
  }
  const dialog = reviewing?.choice.policy && (
    <LaunchReview
      switching
      sending={reviewing.sending}
      label={reviewing.choice.label[locale]}
      full={reviewing.choice.policy.requiresOwnerReview}
      restart={!reviewing.sending && reviewing.choice.policy.restarts}
      launch={reviewing.launch}
      name={deviceName ?? reviewing.launch.deviceId}
      cancel={() => finish(false)}
      confirm={() => finish(true)}
    />
  );
  return { device, scopeKey, mode, dialog, confirmSend };
}
