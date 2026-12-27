import type { SimpleCommand } from "../types.js";
import { nonOptionArgs } from "./cli-args.js";
import {
  commandHasUnresolvedSecret,
  isSecretOwner,
  persistenceTokens,
  secretTokens,
} from "./command-tokens.js";
import {
  type ConfigClass,
  type Invocation,
  KEYCHAIN_DUMP,
  LAUNCHCTL_CHANGES,
  type Rule,
  type RuleContext,
} from "./constants.js";
import { gitConfigChangesUserFile } from "./git-gh.js";
import { eachInvocation, invocationsOf } from "./invocations.js";
import { credentialSecretTokens } from "./network-credentials.js";
import { CONFIG_REASONS, configClassOf } from "./path-classification.js";

type ConfigAdder = (cls: ConfigClass, command: SimpleCommand, why?: string) => void;

function matchConfigInvocation(inv: Invocation, command: SimpleCommand, add: ConfigAdder): void {
  if (
    inv.program === "crontab" &&
    (!inv.args.includes("-l") || nonOptionArgs(inv.args).length > 0)
  ) {
    add("ask.persistence", command, "Changes crontab; this needs approval.");
  }
  if (inv.program === "launchctl") {
    const action = nonOptionArgs(inv.args)[0];
    if (action !== undefined && LAUNCHCTL_CHANGES.includes(action)) {
      add("ask.persistence", command, "Changes a launch agent; this needs approval.");
    }
  }
  if (inv.program === "ssh-keygen") {
    add("ask.ssh", command, "Changes ~/.ssh; this needs approval.");
  }
  if (inv.program === "git" && gitConfigChangesUserFile(inv.args)) {
    add("ask.shell-config", command, "Changes ~/.gitconfig; this needs approval.");
  }
  if (inv.program === "security" && inv.args.some((a) => KEYCHAIN_DUMP.test(a))) {
    add("ask.secret-file", command, "Prints a macOS keychain item; this needs approval.");
  }
}

function matchConfigPaths(command: SimpleCommand, ctx: RuleContext, add: ConfigAdder): void {
  // Omit one argument before token deduplication. Even a second reference
  // to this very same file still counts. All other rules see the original.
  const scan =
    typeof ctx.localEntry !== "number"
      ? command
      : {
          ...command,
          argv: command.argv.with(ctx.localEntry, ""),
        };
  const touched = [...persistenceTokens(command, ctx.facts), ...secretTokens(scan, ctx.facts)];
  if (touched.length === 0) return;
  const ownersOnly =
    eachInvocation([command], (inv) => isSecretOwner(inv.program, touched, ctx.facts)).length > 0;
  const credentials = credentialSecretTokens(command, ctx);
  if (ownersOnly || touched.every((path) => credentials.has(path))) return;
  for (const path of touched) {
    if (!credentials.has(path)) add(configClassOf(path, ctx.facts), command);
  }
}

/**
 * What each config class matched in the line: the programs that change those locations
 * themselves (crontab, launchctl, ssh-keygen, `git config --global`, a keychain dump), unresolved
 * words that may name a credential, and every secret or persistence path a command touches other
 * than as its own tool's credential.
 */
function configMatches(
  ctx: RuleContext,
): Map<ConfigClass, { why: string; commands: SimpleCommand[] }> {
  const found = new Map<ConfigClass, { why: string; commands: SimpleCommand[] }>();
  const add: ConfigAdder = (cls, command, why) => {
    const entry = found.get(cls);
    if (entry === undefined) {
      found.set(cls, { why: why ?? CONFIG_REASONS[cls], commands: [command] });
    } else if (!entry.commands.includes(command)) {
      entry.commands.push(command);
    }
  };
  for (const command of ctx.commands) {
    for (const inv of invocationsOf(command)) matchConfigInvocation(inv, command, add);
    if (commandHasUnresolvedSecret(command, ctx)) add("ask.secret-file", command);
    matchConfigPaths(command, ctx, add);
  }
  return found;
}

export function configRule(id: ConfigClass): Rule {
  return {
    id,
    outcome: "ask",
    check: (ctx) => {
      if (id === "ask.secret-file" && ctx.localEntry === null) {
        return {
          reason: "Cannot verify the local device service launch against its declared entry.",
          commands: ctx.commands,
        };
      }
      const match = configMatches(ctx).get(id);
      return match === undefined ? null : { reason: match.why, commands: match.commands };
    },
  };
}
