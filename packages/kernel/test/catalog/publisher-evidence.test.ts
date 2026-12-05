import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  classifyPublisherEvidence,
  normalizePublisherIdentity,
  officialPublisherIdentity,
  samePublisher,
} from "../../src/catalog/provenance.js";
import {
  officialPublisherProblem,
  type PublisherCertificate,
  type VerifiedPublisher,
  verifyPublisher,
} from "../../src/packages/official-publisher.js";

/**
 * Publisher evidence (plan task 1.2e): any GitHub Actions publisher verified with the bundled
 * roots, its identity normalized, and each revision's evidence classified. The fixtures are real
 * npm attestations, verified offline.
 */

const fixture = (file: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8"));

const OFFICIAL = {
  file: "unenrolled-but-provenanced-object-store-s3.json",
  revision: {
    name: "@capybara-hq/plugin-object-store-s3",
    version: "0.1.0-rc.13",
    integrity:
      "sha512-J0bhmRafIoifcZsI6ESTTKClZMSN/cPLVFKfVBIjGTzhGcZobAuTY5+m+j3zMeZCQcEzirBhtF3t76KpslWTZg==",
  },
};
const OTHER_REPOSITORY = {
  file: "signed-other-repository.json",
  revision: {
    name: "@capybara-hq/plugin-model-fake",
    version: "0.1.0-rc.98",
    integrity:
      "sha512-+Z9kL6P/R1yiw6V6NKSQihzSeoFezbr+w5cQBEV+K8Wi10R4Xikk5CXdDSNlfL057ic1siAK3AwzYqRVq3uo2A==",
  },
};
const OTHER_WORKFLOW = {
  file: "signed-other-workflow-and-ref.json",
  revision: {
    name: "@playwright/mcp",
    version: "0.0.86",
    integrity:
      "sha512-4SL9OSINmik3+EObCYJIxH8BkhcqqGU6CM8XIgztW015iBVR9WR6Q0xF180Ery+xuEVyyK5r6nC2bOg3zjgCoA==",
  },
};

describe("verifyPublisher", () => {
  it.each([OFFICIAL, OTHER_REPOSITORY, OTHER_WORKFLOW])(
    "verifies the signing identity of $revision.name",
    ({ file, revision }) => {
      const verified = verifyPublisher(fixture(file), revision);
      const cert = verified.certificate;
      expect(cert.issuer).toBe("https://token.actions.githubusercontent.com");
      expect(cert.identity).toBe(`${cert.repository}/${cert.workflow}@${cert.ref}`);
      expect(cert.repositoryId).toMatch(/^\d+$/);
      expect(cert.ownerId).toMatch(/^\d+$/);
      expect(cert.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(verified.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    },
  );

  it("tells the official release identity from any other", () => {
    const official = verifyPublisher(fixture(OFFICIAL.file), OFFICIAL.revision);
    expect(officialPublisherProblem(official)).toBeUndefined();
    for (const { file, revision } of [OTHER_REPOSITORY, OTHER_WORKFLOW]) {
      expect(officialPublisherProblem(verifyPublisher(fixture(file), revision))).toEqual(
        expect.any(String),
      );
    }
    // the same certificate with another build type or outside the plugin namespace is not official
    expect(officialPublisherProblem({ ...official, buildType: "https://example.com/b" })).toMatch(
      /workflow build/,
    );
    expect(
      officialPublisherProblem({
        ...official,
        revision: { ...official.revision, name: "@capybara-hq/kernel" },
      }),
    ).toMatch(/namespace/);
  });

  it("normalizes the official proof's identity exactly as a verified official attestation", () => {
    const cert = verifyPublisher(fixture(OFFICIAL.file), OFFICIAL.revision).certificate;
    expect(officialPublisherIdentity()).toEqual(normalizePublisherIdentity(cert));
  });

  it("refuses an attestation for another tarball and a tampered signature", () => {
    expect(() =>
      verifyPublisher(fixture(OTHER_WORKFLOW.file), {
        ...OTHER_WORKFLOW.revision,
        integrity: OFFICIAL.revision.integrity,
      }),
    ).toThrow();
    const tampered = fixture(OTHER_WORKFLOW.file);
    tampered.attestations[1].bundle.dsseEnvelope.signatures[0].sig = "AAAA";
    expect(() => verifyPublisher(tampered, OTHER_WORKFLOW.revision)).toThrow();
  });
});

const certificate = (over: Partial<PublisherCertificate> = {}): PublisherCertificate => ({
  issuer: "https://token.actions.githubusercontent.com",
  identity: "https://github.com/acme/plugins/.github/workflows/release.yml@refs/heads/main",
  repository: "https://github.com/acme/plugins",
  repositoryId: "1",
  ownerId: "2",
  workflow: ".github/workflows/release.yml",
  ref: "refs/heads/main",
  commit: "0".repeat(40),
  ...over,
});

describe("normalizePublisherIdentity", () => {
  it("makes spelling variants of one publisher equal", () => {
    const base = normalizePublisherIdentity(certificate());
    expect(base).toEqual({
      issuer: "https://token.actions.githubusercontent.com",
      identity: "https://github.com/acme/plugins/.github/workflows/release.yml",
      repository: "https://github.com/acme/plugins",
      repositoryId: "1",
      ownerId: "2",
      workflow: ".github/workflows/release.yml",
      refClass: "refs/heads/main",
    });
    for (const variant of [
      certificate({ repository: "git+https://GitHub.com/Acme/Plugins.git" }),
      certificate({ repository: "https://github.com/acme/plugins/" }),
      certificate({ issuer: "https://token.actions.githubusercontent.com/" }),
      certificate({ workflow: "./.github/workflows/release.yml" }),
      certificate({ commit: "f".repeat(40) }),
    ]) {
      expect(samePublisher(normalizePublisherIdentity(variant), base)).toBe(true);
    }
  });

  it("treats every release tag as one ref class, and each branch exactly", () => {
    const tag = (ref: string) => normalizePublisherIdentity(certificate({ ref }));
    expect(samePublisher(tag("refs/tags/v1.2.3"), tag("refs/tags/v1.3.0"))).toBe(true);
    expect(tag("refs/tags/v1.2.3").refClass).toBe("refs/tags/*");
    expect(samePublisher(tag("refs/tags/v1.2.3"), tag("refs/heads/main"))).toBe(false);
  });

  it("keeps a changed workflow, branch, repository or repository id a different publisher", () => {
    const base = normalizePublisherIdentity(certificate());
    for (const changed of [
      certificate({ workflow: ".github/workflows/other.yml" }),
      certificate({ ref: "refs/heads/dev" }),
      certificate({ repository: "https://github.com/acme/fork" }),
      certificate({ repositoryId: "9" }),
      certificate({ ownerId: "9" }),
    ]) {
      expect(samePublisher(normalizePublisherIdentity(changed), base)).toBe(false);
    }
  });
});

describe("classifyPublisherEvidence", () => {
  const verified = (cert: PublisherCertificate): VerifiedPublisher => ({
    revision: { name: "x", version: "1", integrity: "sha512-x" },
    certificate: cert,
    buildType: "b",
    evidenceDigest: "d".repeat(64),
  });
  const official = verifyPublisher(fixture(OFFICIAL.file), OFFICIAL.revision);

  it("always refuses a byte-integrity mismatch", () => {
    expect(
      classifyPublisherEvidence({
        integrity: "mismatch",
        attestation: { ok: true, verified: official },
      }),
    ).toMatchObject({ outcome: "refused" });
  });

  it("records a verified identity, normalized, with its evidence digest", () => {
    expect(
      classifyPublisherEvidence({
        integrity: "match",
        attestation: {
          ok: true,
          verified: verified(certificate({ repository: "https://github.com/Acme/Plugins.git" })),
        },
      }),
    ).toEqual({
      outcome: "accepted",
      publisher: { evidence: "verified", identity: normalizePublisherIdentity(certificate()) },
      evidenceDigest: "d".repeat(64),
      signature: { ref: "refs/heads/main", commit: "0".repeat(40) },
    });
  });

  it("refuses an official certificate with another build type under require", () => {
    expect(
      classifyPublisherEvidence({
        integrity: "match",
        attestation: { ok: true, verified: { ...official, buildType: "https://example.com/b" } },
        official: { policy: "require" },
      }),
    ).toMatchObject({ outcome: "refused", reason: expect.stringContaining("workflow build") });
  });

  it("requires the official identity for the official marketplace under require", () => {
    expect(
      classifyPublisherEvidence({
        integrity: "match",
        attestation: { ok: true, verified: official },
        official: { policy: "require" },
      }),
    ).toMatchObject({ outcome: "accepted", publisher: { evidence: "verified" } });
    expect(
      classifyPublisherEvidence({
        integrity: "match",
        attestation: { ok: true, verified: verified(certificate()) },
        official: { policy: "require" },
      }),
    ).toMatchObject({ outcome: "refused" });
    expect(
      classifyPublisherEvidence({
        integrity: "match",
        attestation: { ok: false, reason: "no attestations" },
        official: { policy: "require" },
      }),
    ).toMatchObject({ outcome: "refused", reason: expect.stringContaining("no attestations") });
  });

  it("never anchors an official revision signed by someone else, even under pin-only", () => {
    expect(
      classifyPublisherEvidence({
        integrity: "match",
        attestation: { ok: true, verified: verified(certificate()) },
        official: { policy: "pin-only" },
      }),
    ).toEqual({
      outcome: "accepted",
      publisher: { evidence: "pin_only" },
      foreignIdentity: normalizePublisherIdentity(certificate()),
    });
  });

  it("records pin-only for the official marketplace's pin-only policy, none elsewhere", () => {
    expect(
      classifyPublisherEvidence({ integrity: "match", official: { policy: "pin-only" } }),
    ).toEqual({ outcome: "accepted", publisher: { evidence: "pin_only" } });
    expect(classifyPublisherEvidence({ integrity: "match" })).toEqual({
      outcome: "accepted",
      publisher: { evidence: "none" },
    });
    expect(
      classifyPublisherEvidence({ integrity: "match", attestation: { ok: false, reason: "bad" } }),
    ).toEqual({ outcome: "accepted", publisher: { evidence: "none" } });
  });
});
