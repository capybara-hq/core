import { type DesktopOnlyNoticeProps, useToast } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useSyncExternalStore } from "react";
import { HOME_PATH } from "../../lib/routes";
import { useErrorMessage } from "../../lib/use-error-message";

const noSubscribe = () => () => {};

/**
 * The page's full URL for the desktop-only notice: the path in the server render and the first
 * hydration (the server does not know the origin), `location.href` afterwards.
 */
export function usePageUrl(pathname: string): string {
  return useSyncExternalStore(
    noSubscribe,
    () => window.location.href,
    () => pathname,
  );
}

/**
 * The "Manage this on a computer" notice for the page at `pathname` (design §6.57): the shell's,
 * for a desktop-only route, and a page's own for a path that is configuration only an admin
 * reaches (the admin's new channel form on touch, design §6.72).
 */
export function useDesktopOnlyNotice(pathname: string): DesktopOnlyNoticeProps {
  const t = useTranslations();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const url = usePageUrl(pathname);
  return {
    title: t("desktopOnly.title"),
    description: t("desktopOnly.body"),
    url,
    copyLabel: t("desktopOnly.copy"),
    backLabel: t("desktopOnly.back"),
    backHref: HOME_PATH,
    onCopy: () => {
      void (async () => {
        try {
          await navigator.clipboard.writeText(url);
          toast.success(t("desktopOnly.copied"));
        } catch (e) {
          toast.error(errorMessage(e));
        }
      })();
    },
  };
}
