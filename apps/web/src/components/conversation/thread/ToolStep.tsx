"use client";

import {
  formatBytes,
  ImageViewer,
  ToolGroup,
  type ToolRowData,
  useToast,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import type { CommandAskRow, TimelineTool } from "../../../lib/timeline";
import { attachmentDownloadUrl } from "../../../lib/uploads";
import { useOpenDownload } from "../../SessionFilePreview";
import { type EntryContext, toolImageSrcOf } from "./types";

/** What a command ask on a row asks, in the page language (`chat.askRow.*`). */
function askRowText(a: CommandAskRow, t: ReturnType<typeof useTranslations<"chat">>): string {
  const { key, ...values } = a;
  return t(`askRow.${key}`, values);
}

function baseToolRow(
  r: TimelineTool,
  c: EntryContext,
  t: ReturnType<typeof useTranslations<"chat">>,
  tb: ReturnType<typeof useTranslations<"background">>,
): ToolRowData {
  if (r.lines) return { ...r.row, extra: t("toolLines", r.lines) };
  if (r.background) {
    const taskId = r.background.taskId;
    return {
      ...r.row,
      extra: tb("inBackground"),
      ...(taskId && c.has.openTask
        ? {
            link: {
              label: tb("openTask", { name: r.row.description ?? taskId }),
              onOpen: () => c.cb.current.onOpenTask?.(taskId),
            },
          }
        : {}),
    };
  }
  if (r.ask !== undefined && r.row.extra === undefined) {
    return { ...r.row, extra: askRowText(r.ask, t) };
  }
  return r.row;
}

/** A tool row as the thread draws it: its line range or background label, images, output size. */
function rowOf(
  r: TimelineTool,
  c: EntryContext,
  t: ReturnType<typeof useTranslations<"chat">>,
  tb: ReturnType<typeof useTranslations<"background">>,
): ToolRowData {
  const base = baseToolRow(r, c, t, tb);
  // the images the call's result carried (shown to the agent): thumbnails on the row
  const withImages: ToolRowData =
    r.images !== undefined && r.images.length > 0
      ? {
          ...base,
          detail: {
            ...base.detail,
            images: r.images.map((m) => ({
              id: m.attachmentId,
              name: m.name,
              src: toolImageSrcOf(c, m.attachmentId),
            })),
          },
        }
      : base;
  const total = r.outputId ? c.sizes.get(r.outputId) : undefined;
  const out = withImages.detail?.output;
  if (r.outputId === null || out === undefined) return withImages;
  return {
    ...withImages,
    detail: {
      ...withImages.detail,
      partial: true,
      ...(total === undefined ? {} : { outputBytes: total, outputShownBytes: out.length }),
    },
  };
}

/**
 * One model step's tool calls (a rail step's row, spec §1.2–§1.3): one call as a single tool
 * line, a parallel burst as a tool group; their result images are navigable in one viewer.
 */
export function ToolStep({
  tools,
  c,
  recent,
}: {
  tools: TimelineTool[];
  c: EntryContext;
  recent: boolean;
}): ReactNode {
  const t = useTranslations("chat");
  const tb = useTranslations("background");
  const toast = useToast();
  const openDownload = useOpenDownload();
  const [zoomId, setZoomId] = useState<string | null>(null);
  const cb = c.cb;
  const keyFor = (id: string | undefined) => JSON.stringify([c.orgId, c.conversationId, id]);
  const byRow = new Map(tools.map((tool) => [tool.row.id, tool]));
  const pictures = tools.flatMap((r) => r.images ?? []);
  const zoomIndex = pictures.findIndex((m) => m.attachmentId === zoomId);
  const shown = pictures[zoomIndex];
  return (
    <div
      // the step's calls for tests and e2e (the block's own attributes list all of its calls)
      data-tool-step-keys={tools.map((r) => r.toolKey).join(" ")}
      data-tool-step-status={tools.map((r) => r.row.status).join(" ")}
    >
      <ToolGroup
        inRail
        key={keyFor(tools[0]?.row.id)}
        recent={recent}
        commandPreviewFor={(id) => {
          const key = keyFor(id);
          return {
            manual: byRow.get(id)?.preview === "manual",
            choices: c.toolChoices.get(key),
            onChange: (patch) => c.setToolChoice(key, patch),
          };
        }}
        rows={tools.map((r) => rowOf(r, c, t, tb))}
        onViewAll={(rowId) => {
          const r = byRow.get(rowId);
          if (r) cb.current.onOpenOutput?.(r.callId);
        }}
        onCopy={(rowId) => {
          const text = byRow.get(rowId)?.row.detail?.output;
          if (text === undefined) return;
          navigator.clipboard?.writeText(text).then(
            () => toast.success(t("copied")),
            () => {},
          );
        }}
        onOpenImage={(rowId, i) => {
          const m = byRow.get(rowId)?.images?.[i];
          if (m) setZoomId(m.attachmentId);
        }}
        onImageError={c.onImageError}
      />
      {pictures.length > 0 ? (
        <ImageViewer
          open={zoomIndex >= 0}
          onOpenChange={(open) => {
            if (!open) setZoomId(null);
          }}
          images={pictures.map((m) => ({
            src: toolImageSrcOf(c, m.attachmentId),
            name: m.name,
            size: formatBytes(m.size),
          }))}
          index={Math.max(zoomIndex, 0)}
          onIndexChange={(i) => {
            const next = pictures[i];
            if (next) setZoomId(next.attachmentId);
          }}
          onDownload={(i) => {
            const p = pictures[i];
            if (p) openDownload(attachmentDownloadUrl(c.orgId, p.attachmentId));
          }}
          onOpenInNewTab={(i) => {
            const p = pictures[i];
            if (p) openDownload(attachmentDownloadUrl(c.orgId, p.attachmentId));
          }}
          {...(shown !== undefined && !c.retried.has(shown.attachmentId)
            ? { onRetry: () => c.onImageError(shown.attachmentId) }
            : {})}
        />
      ) : null}
    </div>
  );
}
