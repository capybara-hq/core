import semver from "semver";

type Revision = { version: string; sha512: string | null };

/** Equal precedence does not identify an archive. Distinct git builds and
 * revisions without comparable versions must not displace one another. */
export function supersedesCandidate(revision: Revision, candidate: Revision): boolean {
  return (
    (revision.version === candidate.version && revision.sha512 === candidate.sha512) ||
    (semver.valid(revision.version) !== null &&
      semver.valid(candidate.version) !== null &&
      semver.gt(revision.version, candidate.version))
  );
}
