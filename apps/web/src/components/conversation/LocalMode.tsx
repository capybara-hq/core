"use client";
import { Button, Dialog, Field, Select, Stack, Text, useToast } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { type LocalLaunch, setLocalMode } from "../../lib/conversations";
import { conversationQuery } from "../../lib/query/conversation";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { conversationTargetsQuery } from "../../lib/query/targets";
import { useErrorMessage } from "../../lib/use-error-message";

export function LaunchReview({
  launch,
  name,
  confirm,
  cancel,
  switching = false,
  label,
  full,
  restart = false,
}: {
  launch: LocalLaunch;
  name: string;
  confirm: () => void;
  cancel: () => void;
  switching?: boolean;
  label: string;
  full: boolean;
  restart?: boolean;
}) {
  const t = useTranslations("owner");
  const root =
    launch.root === `~/.capybara/workspace/${launch.deviceId}`
      ? "~/.capybara/workspace/…"
      : launch.root;
  return (
    <Dialog
      open
      title={t(switching ? "switchMode" : "launch")}
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
      footer={
        <>
          <Button variant="ghost" onClick={cancel}>
            {t("cancel")}
          </Button>
          <Button variant="primary" onClick={confirm}>
            {t("confirm")}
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
export function LocalMode({
  orgId,
  id,
  deviceId,
  name,
  agent,
  extension,
  root,
  currentMode,
  modeRevision,
}: {
  orgId: string;
  id: string;
  deviceId: string;
  name: string;
  extension: string;
  agent: string;
  root: string;
  currentMode?: string | undefined;
  modeRevision: number | undefined;
}) {
  const t = useTranslations("owner");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const toast = useToast();
  const qc = useQueryClient();
  const row = keys.org(orgId).conversation(id).row();
  const message = useErrorMessage();
  const read = useQuery({ ...conversationTargetsQuery(orgId), refetchInterval: 10000 });
  const device = read.data?.targets
    .find((x) => x.extension === extension && x.target.key === agent)
    ?.target.devices.find((d) => d.deviceId === deviceId);
  const [selected, setSelected] = useState("");
  type Decision = LocalLaunch & { expectedRevision: number };
  const [ask, setAsk] = useState<Decision>();
  const validRevision =
    modeRevision !== undefined && Number.isSafeInteger(modeRevision) && modeRevision >= 0;
  const write = useAppMutation({
    fn: (l: Decision) => setLocalMode(orgId, id, l),
    invalidates: () => [row, conversationTargetsQuery(orgId).queryKey],
    onSuccess: () => toast.success(t("next")),
    onError: async (e) => {
      if (e.status !== 409) {
        void qc.invalidateQueries({ queryKey: row });
        toast.error(message(e));
        return;
      }
      // A conflict can also mean the new revision committed while the previous tree stops.
      // Never retry the decision automatically or join a read begun before the conflict.
      setSelected("");
      await qc.cancelQueries({ queryKey: row });
      try {
        await Promise.all([
          qc.fetchQuery({ ...conversationQuery(orgId, id), staleTime: 0 }),
          qc.invalidateQueries({ queryKey: conversationTargetsQuery(orgId).queryKey }),
        ]);
        toast.error(t("waiting"));
      } catch (error) {
        toast.error(message(error));
      }
    },
  });
  if (device?.restarting) return <Text tone="warn">{t("restarting")}</Text>;
  const options =
    device?.modes.filter(
      (m) => m.policy?.canSwitch && m.launch?.agent === agent && m.launch.mode === m.id,
    ) ?? [];
  if (!options[0]) return null;
  const mode =
    [selected, currentMode, device?.defaults.mode].find((id) => options.some((o) => o.id === id)) ??
    options[0].id;
  const choice = options.find((o) => o.id === mode);
  const reviewing = options.find((o) => o.id === ask?.mode);
  return (
    <Stack gap={4}>
      {choice?.policy?.restarts && <Text variant="small">{t("restartSession")}</Text>}
      <Stack direction="row" wrap align="center" gap={8}>
        <Field label={t("mode")}>
          <Select
            value={mode}
            onChange={(e) => setSelected(e.target.value)}
            options={options.map((o) => ({ value: o.id, label: o.label[locale] }))}
          />
        </Field>
        <Button
          density="dense"
          disabled={!validRevision || write.isPending || read.isFetching || read.isError}
          onClick={() =>
            mode &&
            validRevision &&
            setAsk({ deviceId, agent, mode, root, expectedRevision: modeRevision })
          }
        >
          {t("switchMode")}
        </Button>
      </Stack>
      {ask && reviewing?.policy && (
        <LaunchReview
          switching
          label={reviewing.label[locale]}
          full={reviewing.policy.requiresOwnerReview}
          restart={reviewing.policy.restarts}
          launch={ask}
          name={name}
          cancel={() => setAsk(undefined)}
          confirm={() => {
            setAsk(undefined);
            if (
              ask.expectedRevision !== modeRevision ||
              ask.root !== root ||
              ask.deviceId !== deviceId ||
              ask.agent !== agent ||
              !options.some((o) => o.id === ask.mode)
            ) {
              toast.error(t("stale"));
              return;
            }
            write.mutate(ask);
          }}
        />
      )}
    </Stack>
  );
}
