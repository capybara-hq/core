"use client";

import {
  type BubbleAttachment,
  BubbleAttachments,
  Button,
  type ComposerTokenData,
  Disclosure,
  formatBytes,
  ImageViewer,
  Stack,
  Text,
  typeBadge,
  UserBubble,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useContext, useState } from "react";
import { cancelLocalSend } from "../../../lib/conversations";
import { type PersonRef, usePersonLookup } from "../../../lib/people";
import { catchUpEvents, conversationQuery } from "../../../lib/query/conversation";
import { useAppMutation } from "../../../lib/query/mutation";
import type { TimelineEntry } from "../../../lib/timeline";
import { fileDownloadUrl } from "../../../lib/uploads";
import { useErrorMessage } from "../../../lib/use-error-message";
import { useOpenDownload } from "../../SessionFilePreview";
import { useSession } from "../../shell/session";
import { WorkspaceActions } from "../thread/WorkspaceActions";
import { type EntryContext, imageSrcOf } from "./types";

type UserTimelineEntry = Extract<TimelineEntry, { kind: "user" }>;

function SendStatus({
  send,
  c,
}: {
  send: NonNullable<UserTimelineEntry["localSend"]>;
  c: EntryContext;
}) {
  const t = useTranslations("chat.external.send");
  const status = useTranslations("chat.status");
  const { orgId, conversationId } = c;
  const toast = useToast();
  const message = useErrorMessage();
  const client = useQueryClient();
  const cancel = useAppMutation({
    fn: () => cancelLocalSend(orgId, conversationId, send.messageId),
    invalidates: () => [conversationQuery(orgId, conversationId).queryKey],
    onSuccess: ({ result }) => {
      if (result === "started") toast.error(t("started"));
      else
        void catchUpEvents(client, orgId, conversationId).catch((error) =>
          toast.error(message(error)),
        );
    },
    onError: (error) => toast.error(message(error)),
  });
  if (send.status !== "waiting" && send.status !== "stopping" && send.status !== "sending")
    return (
      <Text variant="small" tone={send.status === "cancelled" ? "muted" : "warn"}>
        {t(send.status)}
      </Text>
    );
  return (
    <Stack direction="row" align="center" gap={8} wrap>
      <Text variant="small" tone="muted">
        {send.status === "sending" ? status("sending") : t(send.status)}
      </Text>
      <Button
        variant="ghost"
        density="dense"
        disabled={cancel.isPending}
        onClick={() => cancel.mutate()}
      >
        {t("cancel")}
      </Button>
    </Stack>
  );
}

function buildUserAttachments(
  e: UserTimelineEntry,
  srcOf: (id: string) => string,
): BubbleAttachment[] {
  return [
    ...e.files.map(
      (f): BubbleAttachment => ({
        id: f.attachmentId,
        kind: f.kind === "image" ? "image" : "file",
        name: f.name,
        type: typeBadge(f.name, f.mediaType),
        ...(f.size !== undefined ? { size: formatBytes(f.size) } : {}),
        ...(f.kind === "image" ? { src: srcOf(f.attachmentId) } : {}),
      }),
    ),
    // referenced project files: named by their path, nothing to open or download
    ...(e.projectFiles ?? []).map(
      (path): BubbleAttachment => ({
        id: `project:${path}`,
        kind: "file",
        name: path,
        type: typeBadge(path, ""),
        downloadable: false,
      }),
    ),
    // referenced conversations: link chips to their pages (a gone one opens the route's
    // not-found or archived page); an empty title draws "Untitled conversation"
    ...(e.conversationRefs ?? []).map(
      (ref): BubbleAttachment => ({
        id: `conversation:${ref.id}`,
        kind: "conversation",
        name: ref.title ?? "",
        href: `/chat/${encodeURIComponent(ref.id)}`,
      }),
    ),
    ...e.attachments.map(
      (a): BubbleAttachment => ({
        id: `@${a.appId}:${a.uri}`,
        kind: "file",
        name: `@${a.name} · ${a.appName}`,
        downloadable: false,
      }),
    ),
  ];
}

function userStatusText(
  e: UserTimelineEntry,
  t: ReturnType<typeof useTranslations<"chat">>,
): string | undefined {
  if (e.waitsFor !== undefined) return t("skillWaits", { skill: e.waitsFor });
  if (e.interjection === "included") return t("interjectionIncluded");
  if (e.interjection === "uncovered") {
    return t(e.pending ? "interjectionPending" : "interjectionUncovered");
  }
  return undefined;
}

function userAuthorOf(
  authorAccountId: string | undefined,
  viewerId: string,
  person: (id: string) => PersonRef | null,
  departedLabel: string,
): { name: string; avatarUrl: string | null } | undefined {
  // The circle names who wrote it: the viewer's own messages need none; an author who left
  // gets the departed avatar (the initial of "Former member").
  if (authorAccountId === undefined || authorAccountId === viewerId) return undefined;
  const writer = person(authorAccountId);
  return { name: writer?.name ?? departedLabel, avatarUrl: writer?.avatarUrl ?? null };
}

function userTokenAction(
  tok: ComposerTokenData,
  orgId: string,
  listedFiles: ReadonlySet<string> | undefined,
  onOpenFile: ((id: string) => void) | undefined,
  openDownload: (url: string) => void,
) {
  if (tok.kind === "conversation") return { href: `/chat/${encodeURIComponent(tok.id)}` };
  if (tok.kind === "file") {
    return {
      onOpen: () => {
        if (onOpenFile && listedFiles?.has(tok.id)) onOpenFile(tok.id);
        else openDownload(fileDownloadUrl(orgId, tok.id));
      },
    };
  }
  return undefined;
}

export function UserEntry({ e, c }: { e: UserTimelineEntry; c: EntryContext }): ReactNode {
  const t = useTranslations("chat");
  const tp = useTranslations("people");
  const { me } = useSession();
  const openDownload = useOpenDownload();
  const person = usePersonLookup(c.people);
  /** The image this entry's viewer shows (§5.6): a thumbnail click sets it, closing clears it. */
  const [zoomId, setZoomId] = useState<string | null>(null);

  const { orgId, retried, onImageError, listedFiles } = c;
  const onOpenFile = c.has.openFile ? (id: string) => c.cb.current.onOpenFile?.(id) : undefined;
  const srcOf = (id: string) => imageSrcOf(c, id);

  const workspace = useContext(WorkspaceActions);
  const sending =
    e.seq === -1
      ? workspace?.pending.find((p) => p.clientMessageId === e.clientMessageId)
      : undefined;
  const atts: BubbleAttachment[] = sending
    ? sending.files.map((f, i) => ({ ...f, id: `pending:${i}`, downloadable: false }))
    : buildUserAttachments(e, srcOf);
  // The message's images, all navigable in the viewer; the one it shows is `zoomId`.
  const pictures = e.files.filter((f) => f.kind === "image");
  const zoomIndex = pictures.findIndex((f) => f.attachmentId === zoomId);
  const shown = pictures[zoomIndex];
  const status = userStatusText(e, t);
  const details =
    e.localSend || e.instructions !== undefined || status !== undefined ? (
      <>
        {e.localSend ? <SendStatus send={e.localSend} c={c} /> : null}
        {e.instructions !== undefined ? (
          <Disclosure summary={t("skillInstructions")}>
            <Text variant="small" tone="muted" pre>
              {e.instructions}
            </Text>
          </Disclosure>
        ) : null}
        {status !== undefined ? (
          <Text variant="small" tone="muted">
            {status}
          </Text>
        ) : null}
      </>
    ) : undefined;
  const author = userAuthorOf(e.authorAccountId, me.account.id, person, tp("departed"));

  return (
    <>
      <UserBubble
        queued={!!sending}
        {...(e.segments !== undefined
          ? {
              segments: e.segments,
              // a referenced conversation opens its page, a library file as an upload's
              // chip does (the right panel once listed, else a download)
              tokenAction: (tok: ComposerTokenData) =>
                userTokenAction(tok, orgId, listedFiles, onOpenFile, openDownload),
            }
          : { text: e.text })}
        {...(author !== undefined ? { author } : {})}
        {...(e.interjection ? { interjection: e.interjection } : {})}
        {...(e.sender ? { sender: e.sender.name ?? t("parentAgent") } : {})}
        {...(e.skill ? { skill: e.skill.label } : {})}
        {...(details !== undefined ? { details } : {})}
        {...(atts.length > 0
          ? {
              attachments: (
                <BubbleAttachments
                  items={atts}
                  onImageError={onImageError}
                  onOpen={(id) => {
                    if (sending) return;
                    const file = e.files.find((f) => f.attachmentId === id);
                    // An image zooms in the page; another upload opens in the right panel
                    // once the files list has it (downloads otherwise: before the list is
                    // read again, past its cap, or with no panel); a resource mention or
                    // a project file (not an upload) does nothing.
                    if (file?.kind === "image") setZoomId(id);
                    else if (!id.startsWith("@") && !id.startsWith("project:")) {
                      if (onOpenFile && listedFiles?.has(id)) onOpenFile(id);
                      else openDownload(fileDownloadUrl(orgId, id));
                    }
                  }}
                  onDownload={(id) => {
                    if (id.startsWith("@") || id.startsWith("project:")) return;
                    openDownload(fileDownloadUrl(orgId, id));
                  }}
                />
              ),
            }
          : {})}
      />
      {sending && !sending.retry && (
        <Text variant="small" tone="muted">
          {t("status.sending")}
        </Text>
      )}
      {workspace?.conversationId === c.conversationId && workspace.afterUser(e)}
      {pictures.length > 0 ? (
        <ImageViewer
          open={zoomIndex >= 0}
          onOpenChange={(open) => {
            if (!open) setZoomId(null);
          }}
          images={pictures.map((f) => ({
            src: srcOf(f.attachmentId),
            name: f.name,
            ...(f.size !== undefined ? { size: formatBytes(f.size) } : {}),
          }))}
          index={Math.max(zoomIndex, 0)}
          onIndexChange={(i) => {
            const next = pictures[i];
            if (next) setZoomId(next.attachmentId);
          }}
          onDownload={(i) => {
            const p = pictures[i];
            if (p) openDownload(fileDownloadUrl(orgId, p.attachmentId));
          }}
          // `inline`: the plain URL presigns as an attachment, which would download.
          onOpenInNewTab={(i) => {
            const p = pictures[i];
            if (p) openDownload(fileDownloadUrl(orgId, p.attachmentId, { inline: true }));
          }}
          // One retry per image (a session refresh, then its retry token): none left, no button
          {...(shown !== undefined && !retried.has(shown.attachmentId)
            ? { onRetry: () => onImageError(shown.attachmentId) }
            : {})}
        />
      ) : null}
    </>
  );
}
