"use client";

import { ObjectCard } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type ChannelConnection, channelFailing, channelPluginLabel } from "../lib/channels";
import { labelLocale } from "../lib/extension-label";
import { useChannelLastError } from "./ChannelFields";

/**
 * One channel connection as a card (design spec §6.34, maintainer decision 2026-11-08), shared by
 * the org 渠道 page and the agent page's 渠道 section so the two never drift: its plugin's icon (the
 * name's initial without one), the name as the link to its detail (`link: false`, a viewer who may
 * not open it: plain text), the platform's display name, then the bound agent (`agent`, left out
 * where it is implicit) and the unbound-person mode as the meta, and the running state. While it
 * fails (a last error on a connection not switched off: the kernel never writes the status
 * `error`, a failing connection stays `active` while it retries) the last error is the description
 * and the platform leads the meta. A child of a `CardGrid`.
 */
export function ChannelCard({
  channel: c,
  agent,
  link = true,
}: {
  channel: ChannelConnection;
  /** The bound agent's name (its id when unknown); left out on the agent's own page. */
  agent?: string;
  link?: boolean;
}) {
  const t = useTranslations("channels");
  const lang = labelLocale(useLocale());
  const platform = channelPluginLabel(c, lang);
  const rest = [...(agent !== undefined ? [agent] : []), t(`policy.${c.unboundPolicy}`)];
  const failing = channelFailing(c);
  const lastError = useChannelLastError(c.lastError);
  let state: { label: string; tone: "muted" | "fail" | "ok" };
  if (c.status === "disabled") {
    state = { label: t("status.disabled"), tone: "muted" };
  } else if (failing) {
    state = {
      label: t(c.consumedEvents?.degraded ? "status.degraded" : "status.error"),
      tone: "fail",
    };
  } else {
    state = { label: t("status.active"), tone: "ok" };
  }
  return (
    <ObjectCard
      avatar={{ image: c.pluginIcon ?? null }}
      title={c.name}
      {...(link ? { href: `/channels/${c.id}` } : {})}
      {...(failing
        ? {
            description: lastError ?? platform,
            meta: c.lastError === null ? rest : [platform, ...rest],
          }
        : { description: platform, meta: rest })}
      state={state}
    />
  );
}
