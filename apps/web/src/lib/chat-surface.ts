import { OPTIONAL_STEP_IDS } from "./agents";
import { onboardingConversationPath } from "./routes";

/**
 * Whether `pathname` (without the locale) is a chat surface of the chat-first compact shell (design
 * spec §4.6): the new composer (home or a checklist link) and an existing conversation. On compact
 * a chat surface leads with the menu button that opens the drawer; every other page is pushed and leads
 * with back. `/chat` itself only redirects home, so it is no surface of its own.
 */
export function isChatSurface(pathname: string): boolean {
  return isNewConversationSurface(pathname) || /^\/chat\/[^/]+$/.test(pathname);
}

export function isNewConversationSurface(pathname: string): boolean {
  return (
    pathname === "/" ||
    OPTIONAL_STEP_IDS.some((step) => pathname === onboardingConversationPath(step))
  );
}
