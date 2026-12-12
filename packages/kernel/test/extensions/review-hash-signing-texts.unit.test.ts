import { expect, it } from "vitest";
import { buildPermissionSet } from "../../src/extensions/permission-set.js";
import { reviewDisplay, revisionReviewHash } from "../../src/extensions/review-hash.js";

it("binds both reviewed signing texts to the revision hash", () => {
  const display = (en: string, zh: string) =>
    reviewDisplay({
      revision: { plugin: "p", version: "1", sha512: "0".repeat(128) },
      host: "available",
      server: true,
      approvalScope: { mode: "all" },
      authority: "super_admin",
      publisher: { evidence: "none" },
      set: buildPermissionSet({
        provides: [],
        config: { deployment: [] },
        tables: [],
        permissions: {
          deviceAccess: {
            services: ["echo"],
            hostServices: ["echo"],
            signingTexts: { ask: { zh, en } },
          },
        },
      }),
    });
  const d = display("Run", "运行");
  expect(d.rows).toContainEqual(expect.objectContaining({ en: "Run", zh: "运行" }));
  for (const changed of [display("Test", "运行"), display("Run", "测试")])
    expect(revisionReviewHash(d)).not.toBe(revisionReviewHash(changed));
});
