import {
  getDevice,
  listDevicePrivateHosts,
  listDeviceProjectCandidates,
  listDeviceProjectFiles,
  listDeviceProjects,
  listDevices,
} from "../devices";
import { projectBindingKey } from "../sha256";
import { defineQuery } from "./define";
import { keys } from "./keys";

/**
 * The person's devices in the org (`{ items, defaultId, lastUsedId, providers, defaultProvider }`):
 * the devices page, and the composer's picker and the properties panel read it too.
 */
export const devicesQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).devices(),
    fn: () => listDevices(orgId),
    freshness: "live",
  });

/** One device (a 404 is the page's not-found). */
export const deviceQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).device(id),
    fn: () => getDevice(orgId, id),
    freshness: "live",
  });

/** A device's projects (owner only; project root §4.1). */
export const deviceProjectsQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).deviceProjects(id),
    fn: () => listDeviceProjects(orgId, id),
    freshness: "live",
  });

/**
 * The private hosts a device with an owner remembers (device model simplification §5.2): the
 * device page's approvals.
 */
export const devicePrivateHostsQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).devicePrivateHosts(id),
    fn: () => listDevicePrivateHosts(orgId, id),
    freshness: "live",
  });

/**
 * One directory of a device project (composer menus §5), read only while the project file picker
 * shows it: listing asks the device (it is started for its owner).
 */
export const deviceProjectFilesQuery = (
  orgId: string,
  id: string,
  name: string,
  root: string,
  path: string,
  q: string,
) => {
  const projectBinding = projectBindingKey(id, name, root);
  return defineQuery({
    key: keys.org(orgId).deviceProjectFiles(id, name, projectBinding, path, q),
    fn: () => listDeviceProjectFiles(orgId, id, name, { path, q, projectBinding }),
    freshness: "live",
  });
};

/** How long one scan stays fresh: longer than an add dialog stays open. */
const CANDIDATES_FRESH_MS = 10 * 60_000;

/**
 * A device's project suggestions (one `scan` of its base). Never prefetched: asking the device
 * starts or resumes it, so only the open add form reads it, and an open form scans once (no
 * refetch on window focus, reconnect or a "live" staleness window).
 */
export const deviceProjectCandidatesQuery = (orgId: string, id: string) => ({
  ...defineQuery({
    key: keys.org(orgId).deviceProjectCandidates(id),
    fn: () => listDeviceProjectCandidates(orgId, id),
    freshness: "live",
  }),
  staleTime: CANDIDATES_FRESH_MS,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
});
