import { deploymentKeys } from "./keys/deployment";
import { orgAutomationKeys } from "./keys/org-automations";
import { orgConversationKeys } from "./keys/org-conversation";
import { orgPlatformKeys } from "./keys/org-platform";
import { orgWorkspaceKeys } from "./keys/org-workspace";

/**
 * The only place query keys are built. Every key starts with its scope (`org` + id, `account` + id,
 * or `deployment`), so an org switch or sign-out can drop a whole scope. Area builders are added
 * next to `all` as `[...all, "<area>", ...rest]`.
 *
 * A share link's public reads live under `share` + its code: the page needs no session (an
 * internal link does), and a sign-in or sign-out drops the whole cache anyway.
 *
 * One literal id is allowed: `keys.account("self")`, for `me()` and `maybeMe()`. `/me` is what
 * tells the account id, so it is read before the id is known; nothing else lives under `"self"`.
 */
export const keys = {
  account(accountId: string) {
    const all = ["account", accountId] as const;
    return {
      all: all as readonly unknown[],
      /** The signed-in account (`/me`); only under `keys.account("self")`. */
      me: (): readonly unknown[] => [...all, "me"],
      /** `/me` on a public page: `null` when signed out; only under `keys.account("self")`. */
      maybeMe: (): readonly unknown[] => [...all, "maybeMe"],
      /** The account's linked external identities. */
      identities: (): readonly unknown[] => [...all, "identities"],
      /** The account's preferences (its time zone). */
      preferences: (): readonly unknown[] => [...all, "preferences"],
      /** The account's push registrations (devices that receive notifications). */
      pushRegistrations: (): readonly unknown[] => [...all, "pushRegistrations"],
      /** The account's four push switches. */
      pushPreferences: (): readonly unknown[] => [...all, "pushPreferences"],
    };
  },
  org(orgId: string) {
    const all = ["org", orgId] as const;
    return {
      all: all as readonly unknown[],
      ...orgWorkspaceKeys(all),
      ...orgAutomationKeys(all),
      ...orgPlatformKeys(all),
      ...orgConversationKeys(all),
    };
  },
  share(code: string) {
    const all = ["share", code] as const;
    return {
      all: all as readonly unknown[],
      /** The share's metadata (name, type, who shared it, how it renders). */
      meta: (): readonly unknown[] => [...all, "meta"],
      /** The snapshot's text for the built-in previews. */
      text: (): readonly unknown[] => [...all, "text"],
      /** A view previewer's render of the snapshot (`plugin/id`) by locale. */
      view: (previewer: string, locale: string): readonly unknown[] => [
        ...all,
        "view",
        previewer,
        locale,
      ],
    };
  },
  deployment: deploymentKeys,
};

/** Stands for "any conversation id" in a pattern built from the key builders. */
const ANY_CONVERSATION = "\u0000any-conversation";

type ConversationKeys = ReturnType<ReturnType<(typeof keys)["org"]>["conversation"]>;

/**
 * Whether a key is a conversation's read of the given part in the org, whatever the conversation
 * (`exact`: the part's key itself; otherwise the part as a prefix). The pattern comes from the key
 * builders, so it follows them. A library write (a delete, a share) changes what every
 * conversation's file panel shows, and those reads have no common prefix that leaves the
 * conversations' other reads alone.
 */
export function isConversationKey(
  orgId: string,
  key: readonly unknown[],
  part: (c: ConversationKeys) => readonly unknown[],
  exact = false,
): boolean {
  const pattern = part(keys.org(orgId).conversation(ANY_CONVERSATION));
  if (exact ? key.length !== pattern.length : key.length < pattern.length) return false;
  return pattern.every((p, i) => p === ANY_CONVERSATION || key[i] === p);
}

/** Whether a key is one conversation's file list (`conversation(id).files()`) in the org. */
export const isConversationFilesKey = (orgId: string, key: readonly unknown[]): boolean =>
  isConversationKey(orgId, key, (c) => c.files(), true);

/** Whether a key is one of a conversation's per-file share lists (`conversation(id).fileShares`). */
export const isConversationFileSharesKey = (orgId: string, key: readonly unknown[]): boolean =>
  isConversationKey(orgId, key, (c) => c.fileSharesAll());
