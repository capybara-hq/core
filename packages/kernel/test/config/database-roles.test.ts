import { describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import {
  initProvisionerUrlProblem,
  publicConnectMessage,
  splitRolesVersionMessage,
} from "../../src/db/database-roles.js";

const parse = (db: Record<string, unknown>) =>
  KernelConfigSchema.safeParse({
    db: { url: "postgres://runtime@db/capybara", ...db },
    redis: { url: "redis://unused" },
    masterKey: Buffer.alloc(32, 3).toString("base64"),
  });

const messages = (result: ReturnType<typeof parse>) =>
  result.success ? [] : result.error.issues.map((issue) => issue.message);

describe("db config", () => {
  it("refuses the removed database mode and extension settings", () => {
    expect(parse({}).success).toBe(true);
    for (const removed of ["mode", "extensionProvisioningUrl", "extensionsUrl"]) {
      expect(parse({ [removed]: "postgres://x@db/capybara" }).success).toBe(false);
    }
    expect(messages(parse({ url: "host=db dbname=capybara" }))).toEqual([
      "db.url must be a postgres:// URL: extension logins connect to its endpoint",
    ]);
    expect(
      parse({ provisionerUrl: "postgres://capybara_provisioner:secret@db/capybara" }).success,
    ).toBe(true);
  });

  it("names the server version in the PostgreSQL 16 refusal", () => {
    expect(splitRolesVersionMessage("15.8")).toBe(
      "Split database roles need PostgreSQL 16 or newer (server is 15.8); upgrade PostgreSQL",
    );
  });
});

describe("the split roles' cluster preflight message", () => {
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

  it("requires the provisioner URL for init", () => {
    expect(
      initProvisionerUrlProblem({ provisionerUrl: "postgres://p@db/capybara" }),
    ).toBeUndefined();
    expect(initProvisionerUrlProblem({})).toMatch(/db.provisionerUrl is required for init/);
  });
});
