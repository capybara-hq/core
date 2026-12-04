import { describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { databaseModeProblem, splitRolesVersionMessage } from "../../src/db/database-mode.js";

const parse = (db: Record<string, unknown>) =>
  KernelConfigSchema.safeParse({
    db: { url: "postgres://runtime@db/capybara", ...db },
    redis: { url: "redis://unused" },
    masterKey: Buffer.alloc(32, 3).toString("base64"),
  });

const messages = (result: ReturnType<typeof parse>) =>
  result.success ? [] : result.error.issues.map((issue) => issue.message);

describe("db.mode config", () => {
  it("defaults to single and keeps split exactly where the extension endpoint is configured", () => {
    const single = parse({});
    expect(single.success && single.data.db.mode).toBe("single");
    const split = parse({
      mode: "split",
      extensionsUrl: "postgres://capybara_extensions@db/capybara",
    });
    expect(split.success && split.data.db.mode).toBe("split");
    expect(messages(parse({ mode: "split" }))).toEqual(["db.mode split requires db.extensionsUrl"]);
    expect(
      messages(parse({ extensionsUrl: "postgres://capybara_extensions@db/capybara" })),
    ).toEqual(["db.extensionsUrl requires db.mode split"]);
  });

  it("refuses the provisioner URL in single mode and accepts it in split mode", () => {
    const provisionerUrl = "postgres://capybara_provisioner:secret@db/capybara";
    const refused = parse({ provisionerUrl });
    expect(messages(refused)).toEqual(["db.provisionerUrl is only used when db.mode is split"]);
    expect(JSON.stringify(refused.error?.issues)).not.toContain("secret@");
    expect(
      parse({
        mode: "split",
        extensionsUrl: "postgres://capybara_extensions@db/capybara",
        provisionerUrl,
      }).success,
    ).toBe(true);
  });
});

describe("databaseModeProblem", () => {
  it("accepts the persisted mode and refuses a mismatch either way", () => {
    expect(databaseModeProblem("single", "single")).toBeUndefined();
    expect(databaseModeProblem("split", "split")).toBeUndefined();
    expect(databaseModeProblem("split", "single")).toMatch(/db.mode is split .* one login/);
    expect(databaseModeProblem("single", "split")).toMatch(/no downgrade from split to single/);
  });

  it("lets only the conversion move a single database to split, never back", () => {
    expect(databaseModeProblem("split", "single", { converting: true })).toBeUndefined();
    expect(databaseModeProblem("single", "split", { converting: true })).toMatch(/no downgrade/);
  });

  it("names the server version in the PostgreSQL 16 refusal", () => {
    expect(splitRolesVersionMessage("15.8")).toBe(
      "Split database roles need PostgreSQL 16 or newer (server is 15.8); upgrade PostgreSQL or unset db.provisionerUrl to run with one login",
    );
  });
});
