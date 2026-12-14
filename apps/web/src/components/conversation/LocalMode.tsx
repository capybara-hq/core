"use client";
import { Button, Dialog, Field, Select, Stack, Text, useToast } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { type LocalLaunch, setLocalMode } from "../../lib/conversations";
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
}: {
  orgId: string;
  id: string;
  deviceId: string;
  name: string;
  agent: string;
  root: string;
}) {
  const t = useTranslations("owner");
  const toast = useToast();
  const message = useErrorMessage();
  const read = useQuery({ ...conversationTargetsQuery(orgId), refetchInterval: 10000 });
  const device = read.data?.targets
    .find((x) => x.extension === "local-agents" && x.target.key === agent)
    ?.target.devices.find((d) => d.deviceId === deviceId);
  const [selected, setSelected] = useState("");
  const [ask, setAsk] = useState<LocalLaunch>();
  const write = useAppMutation({
    fn: (l: LocalLaunch) => setLocalMode(orgId, id, l),
    invalidates: () => [conversationTargetsQuery(orgId).queryKey],
    onSuccess: () => toast.success(t("next")),
    onError: (e) => toast.error(e.status === 409 ? t("waiting") : message(e)),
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
          disabled={write.isPending || !options.some((o) => o.id === mode)}
          onClick={() => mode && setAsk({ deviceId, agent, mode, root })}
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
            write.mutate(ask);
          }}
        />
      )}
    </Stack>
  );
}
