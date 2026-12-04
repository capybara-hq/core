/**
 * `capybara-plugin`: pack, check, sync the versions of and release Capybara plugins.
 *
 *   capybara-plugin pack [<dir>...] [--all <root>] [--out <dir>]
 *   capybara-plugin check [--root <dir>] [--plugins <glob>] [--base <ref>]
 *   capybara-plugin sync-versions [--root <dir>] [--plugins <glob>]
 *   capybara-plugin marketplace --write|--check [--base <rev>] [--root <dir>] [--file <path>]
 *                               [--plugins <glob>]
 *   capybara-plugin bootstrap --check|--write [--file <path>] [--root <dir>]
 *                             [--marketplace <name>] [--out <dir>] [--network]
 *   capybara-plugin release [--dry-run] [--provenance] [--out <dir>] [--auto] [--root <dir>]
 *                           [--plugins <pattern>]... [--marketplace <file>]
 *   capybara-plugin guide <id> [--locale en|zh] [--mode <mode>] [--audience <audience>]
 *                         [--var <name>=<value>]...
 *
 * Relative paths resolve against the current directory of the process (`capybara-plugin pack .`
 * in a package script packs that package). `<command> --help` prints one command's usage.
 */
import { CLI_USAGE, USAGE_BY_COMMAND } from "./usage.js";

type Command = keyof typeof USAGE_BY_COMMAND;
type CommandRunner = (args: string[], cwd: string) => Promise<number>;

/** Lazy loaders so `--help` and light commands never pay to import `@capybara-hq/kernel`. */
const LOADERS: Record<Command, () => Promise<CommandRunner>> = {
  pack: () => import("./pack/cli.js").then((m) => m.packCommand),
  check: () => import("./check/cli.js").then((m) => m.checkCommand),
  "sync-versions": () => import("./check/sync-versions-cli.js").then((m) => m.syncVersionsCommand),
  marketplace: () => import("./marketplace/cli.js").then((m) => m.marketplaceCommand),
  bootstrap: () => import("./bootstrap/cli.js").then((m) => m.bootstrapCommand),
  release: () => import("./release/cli.js").then((m) => m.releaseCommand),
  guide: () => import("./guide/cli.js").then((m) => m.guideCommand),
};

const [command, ...args] = process.argv.slice(2);
const load =
  command !== undefined && Object.hasOwn(LOADERS, command)
    ? LOADERS[command as Command]
    : undefined;
if (command === "--help" || command === "-h" || command === "help") {
  console.log(CLI_USAGE);
} else if (load === undefined) {
  console.error(
    `${command === undefined ? "no command" : `unknown command ${command}`}\n${CLI_USAGE}`,
  );
  process.exitCode = 2;
} else if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  console.log(`usage: ${USAGE_BY_COMMAND[command as Command]}`);
} else {
  const run = await load();
  try {
    process.exitCode = await run(args, process.cwd());
  } catch (e) {
    // parseArgs rejects unknown options and missing values.
    console.error(`${e instanceof Error ? e.message : String(e)}\n${CLI_USAGE}`);
    process.exitCode = 2;
  }
}
