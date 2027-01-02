"use client";

import { AttachmentStrip, type WorkspaceMenuEntry } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useRef } from "react";
import { attachmentLimitsQuery } from "../../lib/query/conversation";
import { libraryFileSearchQuery } from "../../lib/query/library";
import { acceptAttribute } from "../../lib/uploads";
import { buildAttachmentStripItems } from "../conversation/composer/draft";
import { useObjectUrls } from "../conversation/composer/use-object-urls";
import { useDraftFiles } from "../use-draft-files";
import { item } from "./DirectFrame";

// Keep the submitted files immutable until their receipt arrives. A failed
// delivery still owns the strip, so removing a file cannot invalidate a retry.
export function useDirectFiles(orgId: string, locked: boolean) {
  const t = useTranslations();
  const input = useRef<HTMLInputElement>(null);
  const drafts = useDraftFiles(orgId);
  const { files } = drafts;
  const previews = useObjectUrls(files);
  const limits = useQuery(attachmentLimitsQuery(orgId));
  const available = limits.data?.available === true;
  const recent = useQuery({ ...libraryFileSearchQuery(orgId, ""), enabled: available });
  const addMenu: WorkspaceMenuEntry[] = [];
  if (available && !locked) {
    addMenu.push(item("upload", t("chat.composerMenu.upload"), () => input.current?.click()));
    const choices = recent.data?.files.filter((f) => !files.some((file) => file.id === f.id));
    if (choices?.length) {
      addMenu.push({ kind: "heading", id: "recent", label: t("chat.composerMenu.recentFiles") });
      for (const file of choices)
        addMenu.push(item(file.id, file.name, () => drafts.addLibrary([file], 0)));
    }
    if (recent.isError) addMenu.push(item("retry", t("common.retry"), () => void recent.refetch()));
  }
  const ids = files.flatMap((f) => (f.id ? [f.id] : []));
  const attachments = !locked && (
    <>
      {available && (
        <input
          ref={input}
          type="file"
          multiple
          hidden
          aria-label={t("chat.addFiles")}
          accept={acceptAttribute(drafts.limits)}
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (picked.length) drafts.add(picked);
          }}
        />
      )}
      {files.length > 0 && (
        <AttachmentStrip items={buildAttachmentStripItems(files, previews, drafts)} />
      )}
    </>
  );
  return {
    editor: { attachments, hasFiles: !locked && files.length > 0, addMenu },
    display: {
      files: files.map((f) => {
        const type = f.file?.type ?? f.contentType ?? "";
        const kind: "image" | "file" = type.startsWith("image/") ? "image" : "file";
        return { name: f.name, kind, type };
      }),
    },
    message: ids.length ? { files: ids } : {},
    blocked: (text: string) => drafts.blocking || (!text.trim() && !ids.length),
    sent: () => drafts.removeSent(files.map((f) => f.key)),
    failed: drafts.markFailed,
  };
}
