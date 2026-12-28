"use client";

import {
  FileOutputs,
  ImageOutput,
  ImagePlaceholder,
  RunRow,
  Stack,
  useTimeZone,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { ApiClientError } from "../../../lib/api";
import { artifactDownloadUrl } from "../../../lib/artifacts";
import { withNode } from "../../../lib/node-slot";
import { usePersonLookup } from "../../../lib/people";
import { configureModelsHref, runPresentation } from "../../../lib/run-row";
import { shortTime } from "../../../lib/time";
import type { FailedRun, TimelineEntry } from "../../../lib/timeline";
import { useErrorMessage } from "../../../lib/use-error-message";
import { Person } from "../../Person";
import { useOpenDownload } from "../../SessionFilePreview";
import { useSession } from "../../shell/session";
import { externalFailure } from "../external-failure";
import type { EntryContext } from "./types";

function failedRunSummary(
  e: FailedRun,
  t: ReturnType<typeof useTranslations<"chat">>,
  te: ReturnType<typeof useTranslations<"errors">>,
  errorMessage: ReturnType<typeof useErrorMessage>,
): string {
  if (e.origin === "target") return externalFailure(e, t);
  if (e.hook !== null) {
    return e.hook.plugin !== null
      ? te("run.hook_denied", { plugin: e.hook.plugin })
      : te("run.hook_denied_unknown");
  }
  return errorMessage(new ApiClientError(0, e.code, e.code, [], e.budget ? [e.budget] : []));
}

function failedRunExtraLinks(
  e: FailedRun,
  c: EntryContext,
  t: ReturnType<typeof useTranslations<"chat">>,
): { label: string; href: string }[] {
  const extra: { label: string; href: string }[] = [];
  if (e.localAgent && e.failureCode === "host_consent_missing" && c.links.deviceId) {
    extra.push({
      label: t("project.viewDevice"),
      href: `/devices/${encodeURIComponent(c.links.deviceId)}`,
    });
  }
  if (e.localAgent && (e.failureCode === "quota" || e.failureCode === "rate_limit")) {
    extra.push({ label: t("external.viewQuota"), href: "/p/local-agents/agents" });
  }
  return extra;
}

function FailedRunRow({
  e,
  c,
  label,
  parts,
  facts,
  links,
  onRetry,
}: {
  e: FailedRun;
  c: EntryContext;
  label: string | undefined;
  parts: ReturnType<typeof runPresentation>["parts"];
  facts: ReturnType<typeof runPresentation>["facts"];
  links: ReturnType<typeof runPresentation>["links"];
  onRetry: ((d: FailedRun) => void) | undefined;
}): ReactNode {
  const t = useTranslations("chat");
  const te = useTranslations("errors");
  const errorMessage = useErrorMessage();
  const summary = failedRunSummary(e, t, te, errorMessage);
  const detail = e.hook?.reason ?? e.message;
  const allLinks = [...links, ...failedRunExtraLinks(e, c, t)];
  const canRetry =
    !e.retried && e.retry !== null && e.hook === null && e.key === c.lastFailed && onRetry;
  const fixHref =
    e.origin !== "target" && c.links.configureModels !== null
      ? configureModelsHref(c.links.configureModels, e.code)
      : null;
  const fix = fixHref !== null ? [{ label: t("run.configureModels"), href: fixHref }] : [];
  return (
    <RunRow
      status="failed"
      {...(label !== undefined ? { label } : {})}
      parts={parts}
      {...(e.retried ? { statusText: t("run.failedRetried"), defaultOpen: false } : {})}
      error={{ summary, ...(detail !== "" ? { detail } : {}) }}
      facts={facts}
      {...(canRetry ? { onRetry: () => onRetry(e) } : {})}
      links={[...fix, ...allLinks]}
    />
  );
}

export function RunEntry({
  e,
  c,
}: {
  e: Extract<TimelineEntry, { kind: "run" }>;
  c: EntryContext;
}): ReactNode {
  const t = useTranslations("chat");
  const locale = useLocale();
  const timeZone = useTimeZone();
  const { me } = useSession();
  const person = usePersonLookup(c.people);
  const onRetry = c.has.retry ? (d: FailedRun) => c.cb.current.onRetry?.(d) : undefined;

  // who stopped a run: the system, or a person with their avatar (the viewer reads "You")
  const whoStopped = (id: string | null): ReactNode =>
    id === null ? t("system") : <Person person={person(id)} size={16} viewerId={me.account.id} />;

  const { label, parts, facts, links } = runPresentation(
    e,
    locale,
    t,
    c.links.trajectory,
    c.conversationId,
  );
  if (e.status === "ok" && e.limit !== undefined) {
    return (
      <RunRow
        status="warning"
        {...(label !== undefined ? { label } : {})}
        parts={parts}
        statusText={t(`run.limit.${e.limit}`)}
        facts={facts}
        links={links}
      />
    );
  }
  if (e.status === "ok") {
    return (
      <RunRow
        status="ok"
        {...(label !== undefined ? { label } : {})}
        parts={parts}
        completion={{
          ...(e.tokens ? { usage: e.tokens } : {}),
          ...(links[0] ? { trajectory: links[0] } : {}),
        }}
      />
    );
  }
  if (e.status === "stopped") {
    return (
      <RunRow
        status="stopped"
        {...(label !== undefined ? { label } : {})}
        parts={parts}
        statusText={
          e.origin === "target"
            ? t(e.unhandled ? "external.failures.stopped" : "external.stopped")
            : withNode(
                (who) => t("run.stopped", { who, time: shortTime(e.at, locale, timeZone) }),
                whoStopped(e.byAccountId),
              )
        }
        facts={facts}
        links={links}
      />
    );
  }
  return (
    <FailedRunRow
      e={e}
      c={c}
      label={label}
      parts={parts}
      facts={facts}
      links={links}
      onRetry={onRetry}
    />
  );
}

export function FilesEntry({
  e,
  c,
}: {
  e: Extract<TimelineEntry, { kind: "files" }>;
  c: EntryContext;
}): ReactNode {
  const t = useTranslations("chat");
  const openDownload = useOpenDownload();
  const { orgId, conversationId, removedFiles, selectedFile } = c;
  const onOpenFile = c.has.openFile ? (id: string) => c.cb.current.onOpenFile?.(id) : undefined;
  const onMoreFiles = c.has.moreFiles ? () => c.cb.current.onMoreFiles?.() : undefined;
  const rest = e.others;
  const open = (id: string) => onOpenFile?.(id);
  return (
    <Stack gap={8}>
      {e.images.map((slot) =>
        slot.kind === "image" ? (
          <ImageOutput
            key={slot.file.id}
            src={artifactDownloadUrl(orgId, conversationId, slot.file.id, { inline: true })}
            name={slot.file.name}
            size={slot.file.size}
            {...(slot.ratio !== null ? { ratio: slot.ratio } : {})}
            onOpen={() => open(slot.file.id)}
            onDownload={() =>
              openDownload(artifactDownloadUrl(orgId, conversationId, slot.file.id))
            }
          />
        ) : (
          <ImagePlaceholder
            key={slot.key}
            ratio={slot.ratio}
            index={slot.index}
            count={slot.count}
          />
        ),
      )}
      {rest.length > 0 ? (
        <FileOutputs
          files={rest.map((f) => ({
            id: f.id,
            name: f.name,
            contentType: f.contentType,
            size: f.size,
            ...(removedFiles?.has(f.id) ? { removed: { reason: t("fileRemoved") } } : {}),
          }))}
          {...(selectedFile !== undefined ? { selected: selectedFile } : {})}
          onOpen={open}
          {...(onMoreFiles ? { onMore: onMoreFiles } : {})}
        />
      ) : null}
    </Stack>
  );
}
