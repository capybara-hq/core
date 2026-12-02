import { describe, expect, it } from "vitest";
import { OrgSecurityPatchSchema } from "../../src/orgs/security-settings.service.js";
import { parseOrgSettings } from "../../src/orgs/settings.service.js";

describe("organization security ceilings", () => {
  it("inherits absent ceilings and narrows malformed storage", () => {
    expect(parseOrgSettings({}).allowedProfiles).toBeUndefined();
    expect(parseOrgSettings({}).projectReach).toBeUndefined();
    const malformed = parseOrgSettings({ allowedProfiles: ["full-access"], projectReach: "bad" });
    expect(malformed.allowedProfiles).toEqual(["request-approval"]);
    expect(malformed.projectReach).toBe("workspace");
  });

  it("requires request-approval and rejects duplicate edits after canonicalizing targets", () => {
    const expectedRevision = "a".repeat(64);
    expect(
      OrgSecurityPatchSchema.safeParse({ expectedRevision, allowedProfiles: ["full-access"] })
        .success,
    ).toBe(false);
    expect(
      OrgSecurityPatchSchema.safeParse({
        expectedRevision,
        gitPush: [
          { target: "Owner/repo.git", denied: true },
          { target: "owner/repo", denied: false },
        ],
      }).success,
    ).toBe(false);
    expect(
      OrgSecurityPatchSchema.parse({
        expectedRevision,
        gitPush: [{ target: " Owner/Repo.git ", denied: true }],
      }).gitPush,
    ).toEqual([{ target: "owner/repo", denied: true }]);
  });
});
