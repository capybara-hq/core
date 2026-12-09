-- #1728: `capybara bootstrap approve` granted a pin the install already ran without promoting it,
-- so the install kept that revision as its candidate and had no approved revision. Promote such
-- installs as the approval now does: the running revision, when it is the candidate and has a live
-- grant, becomes the approved one under that grant's generation, and the candidate is cleared.
-- One live grant per revision (extension_revision_grants_live_uq), so the join is unique.
UPDATE extension_installs AS i
SET approved_version = g.version,
    approved_sha512 = g.sha512,
    approved_generation = g.generation,
    candidate_version = NULL,
    candidate_sha512 = NULL
FROM extension_packages AS p, extension_revision_grants AS g
WHERE p.sha256 = i.sha256
  AND i.candidate_version = i.version
  AND i.candidate_sha512 = p.sha512
  AND g.plugin = i.name
  AND g.version = i.version
  AND g.sha512 = p.sha512
  AND g.state IN ('approved', 'partially_revoked');
