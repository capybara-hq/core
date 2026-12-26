import { describe, expect, it } from "vitest";
import { type DoctorEnv, runDoctor } from "../src/doctor.ts";
import { printReport } from "../src/report.ts";

function makeEnv(over: Partial<DoctorEnv> & { missing?: string[] } = {}): DoctorEnv {
  const { missing = [], ...rest } = over;
  return {
    root: "/repo",
    nodeVersion: "v24.1.0",
    home: "/home/u",
    exec(cmd, args) {
      if (missing.includes(cmd)) return { status: 127, stdout: "" };
      if (cmd === "pnpm") return { status: 0, stdout: "10.4.0\n" };
      if (cmd === "git" && args[1] === "--get-regexp") {
        return { status: 0, stdout: "remote.origin.url https://github.com/capybara-hq/core.git\n" };
      }
      if (cmd === "git" && args[0] === "config") {
        if (args.includes("core.hooksPath")) return { status: 0, stdout: ".githooks\n" };
        return { status: 0, stdout: args[1] === "user.name" ? "Grant\n" : "g@example.com\n" };
      }
      return { status: 0, stdout: "" };
    },
    fileExists: () => false,
    readFile: (p) => (p.endsWith("lock.yaml") ? "lock-v1" : null),
    isSymlinkTo: () => true,
    tcpOpen: async () => true,
    envVar: (name) =>
      name === "CAPYBARA_EXTENSION_HOST__ISOLATION__ENGINE_URL"
        ? "http://10.0.0.2:2375"
        : undefined,
    ...rest,
  };
}

const byId = (checks: Awaited<ReturnType<typeof runDoctor>>, id: string) => {
  const c = checks.find((x) => x.id === id);
  if (c === undefined) throw new Error(`no check ${id}`);
  return c;
};

describe("runDoctor", () => {
  it("all green", async () => {
    const checks = await runDoctor(
      makeEnv({ fileExists: (p) => p === "/home/u/.capybara-test.env" }),
    );
    expect(checks.map((c) => c.id)).toEqual([
      "node",
      "pnpm",
      "deps",
      "docker",
      "skills-link",
      "git-hooks",
      "remotes",
      "git-identity",
      "gh",
      "dev-services",
      "dev-isolation",
      "live-api-env",
    ]);
    expect(checks.every((c) => c.status === "pass")).toBe(true);
    expect(printReport(checks, true)).toBe(0);
  });

  it("detects the upstream from raw config urls (what insteadOf rewrites hide)", async () => {
    const base = makeEnv({ fileExists: (p) => p === "/home/u/.capybara-test.env" });
    const checks = await runDoctor({
      ...base,
      exec(cmd, args) {
        if (cmd === "git" && args[1] === "--get-regexp") {
          return {
            status: 0,
            stdout:
              "remote.origin.url git@github.com:me/core.git\n" +
              "remote.upstream.url https://github.com/capybara-hq/core.git\n",
          };
        }
        return base.exec(cmd, args);
      },
    });
    expect(byId(checks, "remotes").detail).toContain('upstream is "upstream"');
  });

  it("warns when the Node patch version differs from .node-version", async () => {
    const pinned = (p: string) =>
      p === "/repo/.node-version" ? "24.24.0\n" : p.endsWith("lock.yaml") ? "lock-v1" : null;
    const same = await runDoctor(makeEnv({ nodeVersion: "v24.24.0", readFile: pinned }));
    expect(byId(same, "node").status).toBe("pass");
    const other = byId(
      await runDoctor(makeEnv({ nodeVersion: "v24.15.0", readFile: pinned })),
      "node",
    );
    expect(other).toMatchObject({ status: "warn", detail: expect.stringContaining("24.24.0") });
    expect(other.fix).toMatch(/24\.24\.0/);
  });

  it("node 22 fails node", async () => {
    const checks = await runDoctor(makeEnv({ nodeVersion: "v22.3.0" }));
    expect(byId(checks, "node").status).toBe("fail");
    expect(printReport(checks, true)).toBe(1);
  });

  it("lockfile differs fails deps with fix", async () => {
    const checks = await runDoctor(
      makeEnv({ readFile: (p) => (p.endsWith("node_modules/.pnpm/lock.yaml") ? "old" : "new") }),
    );
    expect(byId(checks, "deps")).toMatchObject({ status: "fail", fix: "pnpm install" });
  });

  it(".claude/skills as a text file fails skills-link", async () => {
    const checks = await runDoctor(makeEnv({ isSymlinkTo: () => false }));
    const c = byId(checks, "skills-link");
    expect(c.status).toBe("fail");
    expect(c.fix).toContain("git config core.symlinks true");
  });

  it("missing core.hooksPath fails git-hooks with fix", async () => {
    const base = makeEnv();
    const checks = await runDoctor({
      ...base,
      exec(cmd, args) {
        if (cmd === "git" && args.includes("core.hooksPath")) return { status: 1, stdout: "" };
        return base.exec(cmd, args);
      },
    });
    expect(byId(checks, "git-hooks")).toMatchObject({
      status: "fail",
      fix: "node .githooks/install.mjs --force",
    });
  });

  it("gh missing warns, ok stays true", async () => {
    const checks = await runDoctor(makeEnv({ missing: ["gh"] }));
    expect(byId(checks, "gh").status).toBe("warn");
    expect(printReport(checks, true)).toBe(0);
  });

  it("warns when the dev kernel has no isolated extension host, with the fix", async () => {
    const none = byId(await runDoctor(makeEnv({ envVar: () => undefined })), "dev-isolation");
    expect(none).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("refuses to start"),
      fix: expect.stringContaining("docs/development.md#isolated-extension-host"),
    });
    // the repository's .env and a CAPYBARA_CONFIG_FILE also configure it
    const lock = (p: string) => (p.endsWith("lock.yaml") ? "lock-v1" : null);
    const dotenv = await runDoctor(
      makeEnv({
        envVar: () => undefined,
        readFile: (p) =>
          p === "/repo/.env"
            ? "CAPYBARA_EXTENSION_HOST__ISOLATION__ENGINE_URL=http://10.0.0.2:2375\n"
            : lock(p),
      }),
    );
    expect(byId(dotenv, "dev-isolation")).toMatchObject({
      status: "pass",
      detail: expect.stringContaining(".env"),
    });
    const file = await runDoctor(
      makeEnv({
        envVar: (name) => (name === "CAPYBARA_CONFIG_FILE" ? "dev.yaml" : undefined),
        readFile: (p) =>
          p === "/repo/dev.yaml"
            ? "extensionHost:\n  isolation:\n    engineUrl: http://10.0.0.2:2375\n"
            : lock(p),
      }),
    );
    expect(byId(file, "dev-isolation").status).toBe("pass");
    // an empty value configures nothing
    const empty = await runDoctor(
      makeEnv({
        envVar: () => undefined,
        readFile: (p) =>
          p === "/repo/.env" ? "CAPYBARA_EXTENSION_HOST__ISOLATION__ENGINE_URL=\n" : lock(p),
      }),
    );
    expect(byId(empty, "dev-isolation").status).toBe("warn");
  });

  it("live-api-env skipped when absent and never read", async () => {
    const checks = await runDoctor(
      makeEnv({
        readFile: (p) => {
          if (p.includes(".capybara-test.env")) throw new Error("must not read the env file");
          return p.endsWith("lock.yaml") ? "x" : null;
        },
      }),
    );
    expect(byId(checks, "live-api-env").status).toBe("skip");
  });
});
