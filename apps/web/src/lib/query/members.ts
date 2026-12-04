import type { QueryClient } from "@tanstack/react-query";
import { getMemberBudget, listMemberDirectory, listMembers, type MemberFilters } from "../members";
import type { PagedArgs } from "../paged-url";
import { defineQuery } from "./define";
import { keys } from "./keys";

/**
 * The org's member directory, every member at once and compact (`{ members }`): owner pickers,
 * member checklists and member names outside the members table (`listMemberDirectory`).
 */
export const membersQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).members(),
    fn: () => listMemberDirectory(orgId),
    freshness: "orgConfig",
  });

/** A page of the members table under its search (`/settings/members`, `usePagedQuery`). */
export const membersPageQuery = (orgId: string, args: PagedArgs<MemberFilters>) =>
  defineQuery({
    key: keys.org(orgId).membersPage(args),
    fn: () => listMembers(orgId, args),
    freshness: "orgConfig",
  });

/**
 * The members read of every org in the cache. A person's name and avatar show in every org they
 * belong to, so a profile save refreshes each cached org's list, not only the current one's.
 */
export function cachedMembersKeys(qc: QueryClient): (readonly unknown[])[] {
  return qc
    .getQueryCache()
    .findAll({ predicate: ({ queryKey }) => isMembersKey(queryKey) })
    .map((q) => q.queryKey);
}

/**
 * Whether a key is `keys.org(<its org id>).members()` or a page under it, compared by the
 * builder's own key.
 */
function isMembersKey(key: readonly unknown[]): boolean {
  const orgId = key[1];
  if (typeof orgId !== "string") return false;
  const members = keys.org(orgId).members();
  return members.length <= key.length && members.every((part, i) => key[i] === part);
}

export const memberBudgetQuery = (orgId: string, accountId: string) =>
  defineQuery({
    key: keys.org(orgId).memberBudget(accountId),
    fn: () => getMemberBudget(orgId, accountId),
    freshness: "orgConfig",
  });
