import { libraryDraftFileIds, MAX_DRAFT_PARAM } from "../../lib/routes";
import NewChatView from "./view";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * The workspace home starts a new conversation. Its optional agent, text draft and library file
 * IDs come from `?agent=`, `?draft=` and `?files=`. The layout prefetches the route's queries
 * and the view reads them from the cache.
 */
export default async function NewChatPage({
  searchParams,
}: {
  searchParams: Promise<{
    deviceId?: string | string[];
    agent?: string | string[];
    draft?: string | string[];
    files?: string | string[];
  }>;
}) {
  const { agent, deviceId, draft, files } = await searchParams;
  const text = first(draft)?.slice(0, MAX_DRAFT_PARAM);
  const seed = text?.trim() ? text : null;
  return (
    <NewChatView
      preferredDevice={first(deviceId) ?? null}
      preferredAgent={first(agent) ?? null}
      draft={seed}
      fileIds={libraryDraftFileIds(files)}
    />
  );
}
