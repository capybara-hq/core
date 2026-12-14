"use client";
import { Button, Dialog, Field, Select, Stack, Text, useToast } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { type LocalLaunch, setLocalMode } from "../../lib/conversations";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { conversationTargetsQuery } from "../../lib/query/targets";
import { useErrorMessage } from "../../lib/use-error-message";

export function LaunchReview({
  launch,
  name,
  confirm,
  cancel,
  restart = false,
}: {
  launch: LocalLaunch;
  name: string;
  confirm: () => void;
  cancel: () => void;
  restart?: boolean;
}) {
  const t = useTranslations("owner");
  return (
    <Dialog
      open
      title={t(restart ? "takeover" : "launch")}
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
        <Text>{t("identity", { device: name, id: launch.deviceId })}</Text>
        <Text>
          {t("launchScope", { agent: launch.agent, mode: launch.mode, root: launch.root })}
        </Text>
        {["bypassPermissions", "full-access", "yolo"].includes(launch.mode) && (
          <Text variant="prose" tone="warn">
            {t("yolo")}
          </Text>
        )}
        <Text variant="prose">{t("restartSession")}</Text>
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
  root,
  modeRevision,
}: {
  orgId: string;
  id: string;
  deviceId: string;
  name: string;
  agent: string;
  root: string;
  modeRevision: number | undefined;
}) {
  const t = useTranslations("owner");
  const toast = useToast();
  const qc = useQueryClient();
  const row = keys.org(orgId).conversation(id).row();
  const message = useErrorMessage();
  const read = useQuery({ ...conversationTargetsQuery(orgId), refetchInterval: 10000 });
  const device = read.data?.targets
    .find((x) => x.extension === "local-agents" && x.target.key === agent)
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
    onError: (e) => {
      void qc.invalidateQueries({ queryKey: row });
      toast.error(e.status === 409 ? t("waiting") : message(e));
    },
  });
  if (device?.restarting) return <Text tone="warn">{t("restarting")}</Text>;
  const options =
    device?.modes.filter((m) => m.launch?.agent === agent && m.launch.mode === m.id) ?? [];
  const mode = selected || device?.defaults.mode;
  if (!options.length) return null;
  return (
    <Stack gap={4}>
      <Text variant="small">{t("restartSession")}</Text>
      <Stack direction="row" wrap align="center" gap={8}>
        <Field label={t("mode")}>
          <Select
            value={mode ?? ""}
            onChange={(e) => setSelected(e.target.value)}
            options={options.map((o) => ({ value: o.id, label: o.id }))}
          />
        </Field>
        <Button
          density="dense"
          disabled={!validRevision || write.isPending || !options.some((o) => o.id === mode)}
          onClick={() =>
            mode &&
            validRevision &&
            setAsk({ deviceId, agent, mode, root, expectedRevision: modeRevision })
          }
        >
          {t("takeover")}
        </Button>
      </Stack>
      {ask && (
        <LaunchReview
          restart
          launch={ask}
          name={name}
          cancel={() => setAsk(undefined)}
          confirm={() => {
            setAsk(undefined);
            if (
              ask.expectedRevision !== modeRevision ||
              ask.root !== root ||
              ask.deviceId !== deviceId ||
              ask.agent !== agent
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
