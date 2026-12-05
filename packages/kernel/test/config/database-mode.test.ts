import { describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import {
  databaseModeProblem,
  initProvisionerUrlProblem,
  publicConnectMessage,
  splitRolesVersionMessage,
} from "../../src/db/database-mode.js";

const parse = (db: Record<string, unknown>) =>
  KernelConfigSchema.safeParse({
    db: { url: "postgres://runtime@db/capybara", ...db },
    redis: { url: "redis://unused" },
    masterKey: Buffer.alloc(32, 3).toString("base64"),
  });

const messages = (result: ReturnType<typeof parse>) =>
  result.success ? [] : result.error.issues.map((issue) => issue.message);

describe("db.mode config", () => {
  it("defaults to single, declares split alone and refuses the removed extension settings", () => {
    const single = parse({});
    expect(single.success && single.data.db.mode).toBe("single");
    const split = parse({ mode: "split" });
    expect(split.success && split.data.db.mode).toBe("split");
    for (const removed of ["extensionsUrl", "extensionCredentialsDir"]) {
      expect(parse({ mode: "split", [removed]: "postgres://x@db/capybara" }).success).toBe(false);
    }
    expect(messages(parse({ mode: "split", url: "host=db dbname=capybara" }))).toEqual([
      "db.url must be a postgres:// URL in split mode: extension logins connect to its endpoint",
    ]);
  });

  it("refuses the provisioner URL in single mode and accepts it in split mode", () => {
    const provisionerUrl = "postgres://capybara_provisioner:secret@db/capybara";
    const refused = parse({ provisionerUrl });
    expect(messages(refused)).toEqual(["db.provisionerUrl is only used when db.mode is split"]);
    expect(JSON.stringify(refused.error?.issues)).not.toContain("secret@");
    expect(parse({ mode: "split", provisionerUrl }).success).toBe(true);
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
      "Split database roles need PostgreSQL 16 or newer (server is 15.8); upgrade PostgreSQL or set db.mode to single to run with one login",
    );
  });
});

describe("the split-mode cluster preflight message", () => {
  it("names every open database with its exact, quoted statements and no way around the REVOKE", () => {
    const message = publicConnectMessage([
      { name: "argus", capybara: false },
      { name: "capybara", capybara: true },
      { name: 'odd"name', capybara: false },
    ]);
    expect(message).toContain(
      'The Capybara database "capybara" still grants CONNECT to PUBLIC: run docker/db-roles.sql as the bootstrap administrator, or run REVOKE CONNECT ON DATABASE "capybara" FROM PUBLIC; GRANT CONNECT ON DATABASE "capybara" TO "capybara_owner", "capybara_runtime"; GRANT CONNECT ON DATABASE "capybara" TO "capybara_provisioner" WITH GRANT OPTION;',
    );
    expect(message).toContain(
      'then run: REVOKE CONNECT ON DATABASE "argus" FROM PUBLIC; REVOKE CONNECT ON DATABASE "odd""name" FROM PUBLIC;',
    );
    expect(message).toMatch(
      /pg_hba\.conf rules are additional hardening, but this check reads the database ACL, so the REVOKE is required\.$/,
    );
    expect(publicConnectMessage([{ name: "postgres", capybara: false }])).not.toContain(
      "The Capybara database",
    );
    // a PUBLIC grant another role made is revoked as that role
    const foreign = publicConnectMessage([
      {
        name: "argus",
        capybara: false,
        grantors: [
          { role: "argus", owner: true },
          { role: "team lead", owner: false },
        ],
      },
      { name: "capybara", capybara: true, grantors: [{ role: "ops", owner: false }] },
    ]);
    expect(foreign).toContain(
      'then run: REVOKE CONNECT ON DATABASE "argus" FROM PUBLIC; SET ROLE "team lead"; REVOKE CONNECT ON DATABASE "argus" FROM PUBLIC; RESET ROLE;',
    );
    expect(foreign).toContain(
      'The Capybara database "capybara" still grants CONNECT to PUBLIC, also through a role other than its owner: run SET ROLE "ops"; REVOKE CONNECT ON DATABASE "capybara" FROM PUBLIC; RESET ROLE; then docker/db-roles.sql',
    );
  });

  it("requires the provisioner URL for init in split mode only", () => {
    expect(initProvisionerUrlProblem({ mode: "single" })).toBeUndefined();
    expect(
      initProvisionerUrlProblem({ mode: "split", provisionerUrl: "postgres://p@db/capybara" }),
    ).toBeUndefined();
    expect(initProvisionerUrlProblem({ mode: "split" })).toMatch(
      /db.provisionerUrl is required for init in split mode/,
    );
  });
});
