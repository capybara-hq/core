"use client";

import { useToast } from "@capybara-hq/design";
import { useQueries, useQuery } from "@tanstack/react-query";
import { type RefObject, useEffect, useRef, useState } from "react";
import { retryOnMountOf } from "../../../lib/query/client";
import { attachmentLimitsQuery } from "../../../lib/query/conversation";
import { libraryFileQuery } from "../../../lib/query/library";
import { useErrorMessage } from "../../../lib/use-error-message";
import type { ComposerControl } from "../ComposerBar";

export function useFileSeeding(opts: {
  orgId: string;
  fileIds: readonly string[];
  sent: boolean;
  composer: RefObject<ComposerControl | null>;
}): boolean {
  const { orgId, fileIds, sent, composer } = opts;
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const limitsQ = attachmentLimitsQuery(orgId);
  const limits = useQuery({
    ...limitsQ,
    enabled: fileIds.length > 0,
    retryOnMount: retryOnMountOf(limitsQ.queryKey),
  });
  const fileReads = useQueries({
    queries: fileIds.map((id) => {
      const query = libraryFileQuery(orgId, id);
      return { ...query, retryOnMount: retryOnMountOf(query.queryKey) };
    }),
  });
  const fileScope = JSON.stringify(fileIds);
  const seeded = useRef<string | null>(null);
  const [appliedFileScope, setAppliedFileScope] = useState<string | null>(null);
  const waitingForFiles = fileIds.length > 0 && appliedFileScope !== fileScope;

  // Only the current URL can seed the editable composer. Remember the batch after removal or a
  // failed send restores the draft. While sending, leave new seeds for that editable composer.
  useEffect(() => {
    if (sent || seeded.current === fileScope || composer.current === null) return;
    if (fileIds.length > 0 && (limits.isPending || fileReads.some((read) => read.isPending)))
      return;
    seeded.current = fileScope;
    setAppliedFileScope(fileScope);
    const files = fileReads.flatMap((read, i) =>
      read.isSuccess && read.data.file?.id === fileIds[i] ? [read.data.file] : [],
    );
    composer.current.addLibraryFiles(files);
    const failure = fileReads.find((read) => read.isError);
    if (failure !== undefined) toast.error(errorMessage(failure.error));
  }, [sent, limits.isPending, fileScope, fileIds, fileReads, toast, errorMessage, composer]);

  return waitingForFiles;
}
