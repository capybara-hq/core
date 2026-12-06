import { getDirectoryState, listDirectoryOrgs } from "../directory";
import { defineQuery } from "./define";
import { keys } from "./keys";

/**
 * The org's directory sync state of one extension (the org extension page's 通讯录 section). The
 * section polls it (`refetchInterval`) while `state.running` is true; 立即同步 invalidates it.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export const directoryStateQuery = (orgId: string, plugin: string) =>
  defineQuery({
    key: keys.org(orgId).directoryState(plugin),
    fn: ({ signal }) => getDirectoryState(orgId, plugin, signal).then((r) => r.state),
    freshness: "live",
  });

/**
 * Every org's directory sync state of one extension (the platform tab's 通讯录 summary and the
 * plugin's 组织 tab columns), read page by page.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export const platformDirectoryOrgsQuery = (plugin: string) =>
  defineQuery({
    key: keys.deployment().directoryOrgs(plugin),
    fn: ({ signal }) => listDirectoryOrgs(plugin, signal),
    freshness: "deployment",
  });

/** How often the section reads the state again while a run holds the lock. */
export const DIRECTORY_RUNNING_POLL_MS = 3000;

/**
 * Reads of a directory state after a sync was queued (202) while no run shows yet (not running,
 * last started before the click): about half a minute at the running poll's period, then stop.
 */
export const DIRECTORY_QUEUED_POLLS = 10;
