"use client";

import { Button, Dialog, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";
import { useRouter } from "../i18n/navigation";
import { guardedHref } from "./agent/AgentPage";

/**
 * Unsaved edits on a page that is not a FormPage (the Plugins surface's extension page): while
 * `dirty`, an in-app link (the path, the sidebar, a tab link) is held back before next/link sees
 * it and asked about, as on the agent page; closing or reloading the tab gets the browser's own
 * prompt; an in-page change (a tab switch) goes through `attempt`. Discarding clears `dirty` and
 * goes on. Back and forward are not covered (the agent page's ruling).
 */
export function useLeaveGuard(): {
  dirty: boolean;
  setDirty(dirty: boolean): void;
  /** Runs `go` now, or after the person discards the unsaved edits. */
  attempt(go: () => void): void;
  /** The confirmation, rendered once on the page. */
  dialog: ReactNode;
} {
  const t = useTranslations("leaveGuard");
  const router = useRouter();
  const describedBy = useId();
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState<(() => void) | null>(null);

  useEffect(() => {
    if (!dirty) return;
    const onClick = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const a = target?.closest("a[href]");
      if (!a || a.closest('[role="dialog"]')) return;
      const to = guardedHref(e, a);
      if (to === null) return;
      e.preventDefault();
      e.stopPropagation();
      setPending(() => () => router.push(to));
    };
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // older browsers show the prompt only when returnValue is set
      e.returnValue = "";
    };
    document.addEventListener("click", onClick, true);
    window.addEventListener("beforeunload", onUnload);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [dirty, router]);

  const attempt = useCallback(
    (go: () => void) => {
      if (dirty) setPending(() => go);
      else go();
    },
    [dirty],
  );

  const dialog =
    pending === null ? null : (
      <Dialog
        open
        onOpenChange={(o) => {
          if (!o) setPending(null);
        }}
        title={t("title")}
        describedBy={describedBy}
        footer={
          <>
            <Button variant="ghost" onClick={() => setPending(null)}>
              {t("keep")}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                const go = pending;
                setPending(null);
                setDirty(false);
                go();
              }}
            >
              {t("discard")}
            </Button>
          </>
        }
      >
        <span id={describedBy}>
          <Text variant="prose">{t("body")}</Text>
        </span>
      </Dialog>
    );
  return { dirty, setDirty, attempt, dialog };
}
