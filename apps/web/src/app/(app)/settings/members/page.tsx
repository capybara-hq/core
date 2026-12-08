import { INVITES_PREFIX, MEMBER_BLANK } from "../../../../lib/members";
import { parseMembersTab } from "../../../../lib/org-capability-tabs";
import { NO_FILTERS, pagedUrlOf } from "../../../../lib/paged-url";
import Members from "./view";

/**
 * `/settings/members` (members and up; a setup step): the address's page of the members under its
 * search (`?page=&size=&q=`) and, for admins, of the invitations (`?invitesPage=&invitesSize=`).
 * It reads nothing: the layout prefetches them on a first load (`lib/query/routes.ts`).
 */
export default async function MembersPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const search = (await searchParams) ?? {};
  return (
    <Members
      initialTab={parseMembersTab(search.tab)}
      initial={pagedUrlOf(search, MEMBER_BLANK)}
      invitesInitial={pagedUrlOf(search, NO_FILTERS, INVITES_PREFIX)}
    />
  );
}
