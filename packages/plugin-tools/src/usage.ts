export const PACK_USAGE = "capybara-plugin pack [<dir>...] [--all <root>] [--out <dir>]";
export const CHECK_USAGE = "capybara-plugin check [--root <dir>] [--plugins <glob>] [--base <ref>]";
export const SYNC_VERSIONS_USAGE =
  "capybara-plugin sync-versions [--root <dir>] [--plugins <glob>]";
export const MARKETPLACE_USAGE =
  "capybara-plugin marketplace --write|--check [--base <rev>] [--root <dir>] [--file <path>]\n" +
  "                            [--plugins <glob>]";
export const BOOTSTRAP_USAGE =
  "capybara-plugin bootstrap --check|--write [--file <path>] [--root <dir>] [--marketplace <name>] [--out <dir>] [--network]";
export const RELEASE_USAGE =
  "capybara-plugin release [--dry-run] [--provenance] [--out <dir>] [--auto] [--root <dir>]\n" +
  "                        [--plugins <pattern>]... [--marketplace <file>]";
export const GUIDE_USAGE =
  "capybara-plugin guide <id> [--locale en|zh] [--mode <mode>] [--audience <audience>] [--var <name>=<value>]...";

export const USAGE_BY_COMMAND = {
  pack: PACK_USAGE,
  check: CHECK_USAGE,
  "sync-versions": SYNC_VERSIONS_USAGE,
  marketplace: MARKETPLACE_USAGE,
  bootstrap: BOOTSTRAP_USAGE,
  release: RELEASE_USAGE,
  guide: GUIDE_USAGE,
} as const;

export const CLI_USAGE = `usage: ${Object.values(USAGE_BY_COMMAND).join("\n       ")}`;
