import { daysAgo, formatClockTime, formatListTime, formatRelative } from "../display/date-time";
import { type Locale, messages } from "../i18n";

/** Replace `{key}` placeholders in a design i18n message string. */
export function formatWorkspaceCopy(
  template: string,
  params: Record<string, string | number>,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key: string) =>
    key in params ? String(params[key]) : `{${key}}`,
  );
}

/** Use the viewer's calendar day even within the first hour after midnight. */
export function workspaceTimeFormatter(locale: Locale, now: number, timeZone?: string) {
  const date = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone });
  const copy = messages[locale];
  return (updatedAt: Date) => {
    if (!Number.isFinite(updatedAt.getTime())) return "—";
    if (daysAgo(updatedAt, now, timeZone) !== 0) {
      if (now - updatedAt.getTime() < 3600000) return date.format(updatedAt);
      return formatListTime(updatedAt, locale, now, timeZone);
    }
    const minutes = Math.floor((now - updatedAt.getTime()) / 60000);
    if (minutes < 1) return copy["sidebar.now"];
    if (minutes < 60) return formatRelative(new Date(now - minutes * 60_000), locale, now);
    return formatClockTime(updatedAt, timeZone);
  };
}
