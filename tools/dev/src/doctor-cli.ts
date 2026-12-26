/**
 * Checks a contributor's environment (`pnpm doctor:env`; plain `pnpm doctor` is pnpm's own command).
 *
 *   node tools/dev/src/doctor-cli.ts [--json] [--fix]
 *
 * Runs before `pnpm install`, so it imports only Node built-ins and relative files.
 * `--fix` runs `pnpm install` when `deps` fails and installs `.githooks` when `git-hooks` fails.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { type DoctorEnv, runDoctor } from "./doctor.ts";
import { printReport } from "./report.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");

const env: DoctorEnv = {
  root,
  exec(cmd, args) {
    const r = spawnSync(cmd, args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { status: r.status ?? 1, stdout: r.stdout ?? "" };
  },
  fileExists: (p) => existsSync(p),
  readFile(p) {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  },
  isSymlinkTo(p, target) {
    try {
      return lstatSync(p).isSymbolicLink() && readlinkSync(p) === target;
    } catch {
      return false;
    }
  },
  tcpOpen(port) {
    return new Promise((resolve) => {
      const socket = connect({ host: "127.0.0.1", port });
      const done = (open: boolean) => {
        socket.destroy();
        resolve(open);
      };
      socket.setTimeout(500, () => done(false));
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    });
  },
  envVar: (name) => process.env[name],
  home: homedir(),
  nodeVersion: process.version,
};

const args = process.argv.slice(2);
const json = args.includes("--json");
let checks = await runDoctor(env);
if (args.includes("--fix")) {
  let fixed = false;
  if (checks.some((c) => c.id === "deps" && c.status === "fail")) {
    console.error("Running pnpm install ...");
    spawnSync("pnpm", ["install"], { cwd: root, stdio: ["ignore", json ? 2 : 1, 2] });
    fixed = true;
  }
  if (checks.some((c) => c.id === "git-hooks" && c.status === "fail")) {
    console.error("Installing Git hooks (.githooks) ...");
    spawnSync(process.execPath, [".githooks/install.mjs", "--force"], {
      cwd: root,
      stdio: ["ignore", json ? 2 : 1, 2],
    });
    fixed = true;
  }
  if (fixed) checks = await runDoctor(env);
}
process.exitCode = printReport(checks, json);
