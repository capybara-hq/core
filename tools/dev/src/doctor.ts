import { findUpstream, parseRemoteConfig, REMOTE_URL_CONFIG_ARGS } from "./remotes.ts";
import type { Check } from "./report.ts";

export type DoctorEnv = {
  root: string;
  exec(cmd: string, args: string[]): { status: number; stdout: string };
  fileExists(p: string): boolean;
  readFile(p: string): string | null;
  isSymlinkTo(p: string, target: string): boolean;
  tcpOpen(port: number): Promise<boolean>;
  /** The shell's environment variable `name`. */
  envVar(name: string): string | undefined;
  home: string;
  nodeVersion: string;
};

const ISOLATION_ENGINE_KEY = "CAPYBARA_EXTENSION_HOST__ISOLATION__ENGINE_URL";

/**
 * Where the dev kernel's `extensionHost.isolation` is configured, if anywhere: the shell, the
 * repository's `.env` (which `capybara` loads), or the file `CAPYBARA_CONFIG_FILE` names.
 */
function isolationSource(env: DoctorEnv): string | null {
  if (env.envVar(ISOLATION_ENGINE_KEY)) return "the shell environment";
  const dotenv = env.readFile(`${env.root}/.env`) ?? "";
  if (new RegExp(`^\\s*${ISOLATION_ENGINE_KEY}=\\S`, "m").test(dotenv)) return ".env";
  const file = env.envVar("CAPYBARA_CONFIG_FILE");
  const config = file ? env.readFile(file.startsWith("/") ? file : `${env.root}/${file}`) : null;
  if (config !== null && /^\s*engineUrl\s*:/m.test(config)) return file ?? null;
  return null;
}

function major(version: string): number {
  return Number.parseInt(version.trim().replace(/^v/, ""), 10);
}

export async function runDoctor(env: DoctorEnv): Promise<Check[]> {
  const checks: Check[] = [];
  const at = (p: string) => `${env.root}/${p}`;

  const nodeMajor = major(env.nodeVersion);
  // CI runs the exact version in .node-version; another patch can behave differently.
  const pinned = env.readFile(at(".node-version"))?.trim();
  const found = env.nodeVersion.trim().replace(/^v/, "");
  const patchDiffers = nodeMajor === 24 && pinned !== undefined && pinned !== found;
  checks.push({
    id: "node",
    title: "Node.js 24",
    status: nodeMajor !== 24 ? "fail" : patchDiffers ? "warn" : "pass",
    detail: patchDiffers
      ? `found ${env.nodeVersion}, CI runs ${pinned}`
      : `found ${env.nodeVersion}`,
    ...(nodeMajor !== 24
      ? { fix: "Install Node.js 24 (for example with nvm, fnm or mise)." }
      : patchDiffers
        ? { fix: `Install Node.js ${pinned} (.node-version), e.g. fnm install ${pinned}` }
        : {}),
  });

  const pnpm = env.exec("pnpm", ["--version"]);
  const pnpmOk = pnpm.status === 0 && major(pnpm.stdout) === 10;
  checks.push({
    id: "pnpm",
    title: "pnpm 10",
    status: pnpmOk ? "pass" : "fail",
    detail: pnpm.status === 0 ? `found ${pnpm.stdout.trim()}` : "pnpm not found",
    ...(pnpmOk
      ? {}
      : { fix: "Install pnpm 10: corepack enable && corepack prepare pnpm@10 --activate" }),
  });

  const installed = env.readFile(at("node_modules/.pnpm/lock.yaml"));
  const lock = env.readFile(at("pnpm-lock.yaml"));
  const depsOk = installed !== null && lock !== null && installed === lock;
  checks.push({
    id: "deps",
    title: "Dependencies match the lockfile",
    status: depsOk ? "pass" : "fail",
    detail: depsOk
      ? "node_modules matches pnpm-lock.yaml"
      : installed === null
        ? "dependencies are not installed"
        : "node_modules differs from pnpm-lock.yaml",
    ...(depsOk ? {} : { fix: "pnpm install" }),
  });

  const docker = env.exec("docker", ["info"]);
  checks.push({
    id: "docker",
    title: "Docker daemon reachable",
    status: docker.status === 0 ? "pass" : "fail",
    detail: docker.status === 0 ? "docker info succeeded" : "docker daemon not reachable",
    ...(docker.status === 0
      ? {}
      : { fix: "Install and start Docker; tests start their own Postgres and Valkey containers." }),
  });

  const linkOk = env.isSymlinkTo(at(".claude/skills"), "../.agents/skills");
  checks.push({
    id: "skills-link",
    title: ".claude/skills symlink",
    status: linkOk ? "pass" : "fail",
    detail: linkOk
      ? ".claude/skills -> ../.agents/skills"
      : ".claude/skills is not a symlink to ../.agents/skills",
    ...(linkOk
      ? {}
      : {
          fix: "Run `git config core.symlinks true` and re-checkout the file: rm -rf .claude/skills && git checkout -- .claude/skills",
        }),
  });

  const hooksPath = env.exec("git", ["config", "--get", "core.hooksPath"]);
  const hooksVal = hooksPath.stdout.trim();
  const hooksOk = hooksPath.status === 0 && hooksVal === ".githooks";
  checks.push({
    id: "git-hooks",
    title: "Git branch-safety hooks",
    status: hooksOk ? "pass" : "fail",
    detail: hooksOk
      ? "core.hooksPath is .githooks"
      : hooksPath.status === 0 && hooksVal !== ""
        ? `core.hooksPath is "${hooksVal}", expected ".githooks"`
        : "core.hooksPath is not set (.githooks are inactive)",
    ...(hooksOk ? {} : { fix: "node .githooks/install.mjs --force" }),
  });

  const remotes = parseRemoteConfig(env.exec("git", REMOTE_URL_CONFIG_ARGS).stdout);
  const upstream = findUpstream(remotes, "core");
  checks.push({
    id: "remotes",
    title: "Upstream remote",
    status: upstream !== null ? "pass" : "fail",
    detail:
      upstream === null
        ? "no remote points to github.com/capybara-hq/core (accepted URL forms: https://github.com/capybara-hq/core, git@github.com:capybara-hq/core, ssh://git@github.com/capybara-hq/core)"
        : upstream.fork
          ? `fork clone; upstream is "${upstream.remote}"`
          : 'main repository; upstream is "origin"',
    ...(upstream === null
      ? { fix: "git remote add upstream https://github.com/capybara-hq/core.git" }
      : {}),
  });

  const name = env.exec("git", ["config", "user.name"]);
  const email = env.exec("git", ["config", "user.email"]);
  const identityOk =
    name.status === 0 &&
    name.stdout.trim() !== "" &&
    email.status === 0 &&
    email.stdout.trim() !== "";
  checks.push({
    id: "git-identity",
    title: "Git identity",
    status: identityOk ? "pass" : "fail",
    detail: identityOk
      ? `${name.stdout.trim()} <${email.stdout.trim()}>`
      : "git user.name or user.email is not set",
    ...(identityOk
      ? {}
      : {
          fix: 'git config --global user.name "Your Name" && git config --global user.email "you@example.com"',
        }),
  });

  const ghVersion = env.exec("gh", ["--version"]);
  const ghAuth = ghVersion.status === 0 ? env.exec("gh", ["auth", "status"]) : null;
  const ghOk = ghAuth !== null && ghAuth.status === 0;
  checks.push({
    id: "gh",
    title: "GitHub CLI logged in",
    status: ghOk ? "pass" : "warn",
    detail:
      ghAuth === null ? "gh not installed" : ghOk ? "gh is authenticated" : "gh is not logged in",
    ...(ghOk
      ? {}
      : {
          fix:
            ghAuth === null
              ? "Install the GitHub CLI (https://cli.github.com), then run `gh auth login`."
              : "gh auth login",
        }),
  });

  const [pg, valkey] = await Promise.all([env.tcpOpen(5432), env.tcpOpen(6379)]);
  const svc = (up: boolean, label: string) => `${label} ${up ? "up" : "down"}`;
  checks.push({
    id: "dev-services",
    title: "Local dev services",
    status: pg && valkey ? "pass" : "warn",
    detail: `${svc(pg, "Postgres :5432")}, ${svc(valkey, "Valkey :6379")}`,
    ...(pg && valkey
      ? {}
      : {
          fix: "Only needed for the dev stack, not for tests: docker compose -f docker/compose.dev.yaml up -d",
        }),
  });

  // Object storage runs only in the isolated tier: a kernel without isolation does not start
  const isolation = isolationSource(env);
  checks.push({
    id: "dev-isolation",
    title: "Isolated extension host for the dev kernel",
    status: isolation !== null ? "pass" : "warn",
    detail:
      isolation !== null
        ? `extensionHost.isolation is set in ${isolation}`
        : "extensionHost.isolation is not configured: `pnpm dev:kernel` refuses to start (object storage runs only isolated)",
    ...(isolation !== null
      ? {}
      : {
          fix: `Only needed for the dev stack, not for tests: run the kernel on a Linux host with the isolated tier and set ${ISOLATION_ENGINE_KEY} and the other extensionHost.isolation keys (docs/development.md#isolated-extension-host)`,
        }),
  });

  const hasEnv = env.fileExists(`${env.home}/.capybara-test.env`);
  checks.push({
    id: "live-api-env",
    title: "Live API test env file",
    status: hasEnv ? "pass" : "skip",
    detail: hasEnv
      ? "~/.capybara-test.env present"
      : "~/.capybara-test.env not found (optional, live API tests only)",
  });

  return checks;
}
