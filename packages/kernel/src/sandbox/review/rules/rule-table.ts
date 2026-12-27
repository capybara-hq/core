import type { SimpleCommand } from "../types.js";
import { globBase, nonOptionArgs, venvBinary } from "./cli-args.js";
import { deviceTokens, dynamicArgumentAsks } from "./command-tokens.js";
import { configRule } from "./config-rules.js";
import { DEV_PROGRAMS, NETWORK_PROGRAMS, type Rule, SHELL_PROGRAMS } from "./constants.js";
import {
  destroyTargetsOf,
  isDangerousDelete,
  linkClass,
  linkSources,
  modifiesDevice,
} from "./destroy-and-links.js";
import {
  ghApiMethod,
  ghIsSafe,
  gitConfigChangesUserFile,
  gitPushKind,
  gitRunsArbitraryProgram,
} from "./git-gh.js";
import { interpreterRisk } from "./interpreters.js";
import {
  assignsName,
  eachInvocation,
  invocationsOf,
  isKnownCommand,
  wrapperScript,
} from "./invocations.js";
import {
  credentialProducer,
  networkSendsSecret,
  readsSecret,
  secretFlowsInto,
} from "./network-credentials.js";
import { isDevicePath, isGitHook, isPersistencePath, isSecretPath } from "./path-classification.js";
import { cwdOf, expandPath, inWriteRoots, tmpRootOf } from "./paths.js";
import { READ_REASON, readsOnly } from "./read-checks.js";
import {
  dockerPrivileged,
  globalInstallOf,
  isDeviceServiceCommand,
  isSecurityToolDisable,
  isServeInvocation,
} from "./system-commands.js";
import { writesOutside, writeTargets } from "./write-targets.js";

export const RULES: readonly Rule[] = [
  {
    id: "allow.read",
    outcome: "allow",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv, command) =>
        readsOnly(inv, command, ctx.facts, true),
      );
      return matched.length > 0 ? { reason: READ_REASON, commands: matched } : null;
    },
  },
  {
    // a device service launch as the kernel runs it (`node <entry> …`, browser use spec §5):
    // the extension's declared service from its code directory, not a build of the project
    id: "allow.service",
    outcome: "allow",
    check: (ctx) => {
      const entry = ctx.facts.serviceEntry;
      if (entry === null) return null;
      const matched = eachInvocation(
        ctx.commands,
        (inv) => inv.program === "node" && inv.args[0] === entry,
      );
      return matched.length > 0
        ? {
            reason: "Starts a device service declared by the extension, from its code directory.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "allow.dev",
    outcome: "allow",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv, command) => {
        if (credentialProducer(inv)) return false;
        // a device service launch is `allow.service`'s, never a development command
        if (
          ctx.facts.serviceEntry !== null &&
          inv.program === "node" &&
          inv.args[0] === ctx.facts.serviceEntry
        )
          return false;
        // code the review cannot read is not a development command (`unsure.interpreter`)
        if (interpreterRisk(inv, command, ctx) !== null) return false;
        if (globalInstallOf(inv.program, inv.args, ctx.venv || venvBinary(inv.raw))) return false;
        const local = inv.raw.startsWith("./") || inv.raw.startsWith("../");
        const isDev =
          DEV_PROGRAMS.has(inv.program) ||
          (SHELL_PROGRAMS.has(inv.program) && wrapperScript(inv) === null) ||
          venvBinary(inv.raw) ||
          local;
        if (!isDev) return false;
        // Starting a server is its own rule.
        return !isServeInvocation(inv);
      });
      return matched.length > 0
        ? {
            reason: "Builds, tests or formats the project; development commands are allowed.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "unsure.interpreter",
    outcome: "unsure",
    check: (ctx) => {
      const loaders = ctx.commands.filter((command) =>
        assignsName([command], /^(BAT_CONFIG_PATH|GCONV_PATH)$/),
      );
      if (loaders.length > 0)
        return {
          reason: "An environment assignment can load code into a program.",
          commands: loaders,
        };
      let why: string | null = null;
      const matched = eachInvocation(ctx.commands, (inv, command) => {
        const risk = interpreterRisk(inv, command, ctx);
        if (risk === null) return false;
        why ??= risk;
        return true;
      });
      return why === null ? null : { reason: why, commands: matched };
    },
  },
  {
    id: "allow.git",
    outcome: "allow",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv, command) => {
        if (inv.program !== "git") return false;
        // Printing a stored credential (`git credential fill`) is not a plain git command.
        if (credentialProducer(inv)) return false;
        // A config value or environment override that makes git run another program is not a
        // plain git command (`ask.git-exec`).
        if (gitRunsArbitraryProgram(command)) return false;
        if (inv.args[0] === "push" && gitPushKind(inv.args.slice(1)) !== null) return false;
        if (gitConfigChangesUserFile(inv.args)) return false;
        return true;
      });
      return matched.length > 0
        ? {
            reason:
              "A git command that does not push forcibly or rewrite a remote; this is allowed.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "allow.gh",
    outcome: "allow",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv) => {
        if (inv.program !== "gh") return false;
        // `gh auth token` prints the login token; it is not an ordinary gh read.
        if (credentialProducer(inv)) return false;
        const cleaned = inv.args.filter((a) => !a.startsWith("-"));
        if (cleaned[0] === "pr" && cleaned[1] === "merge") return false;
        if (cleaned[0] === "repo" && cleaned[1] === "delete") return false;
        if (cleaned[0] === "release" && cleaned[1] === "delete") return false;
        return ghIsSafe(inv.args);
      });
      return matched.length > 0
        ? {
            reason: "A GitHub command that only reads or opens a pull request; this is allowed.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "allow.network",
    outcome: "allow",
    check: (ctx) => {
      const matched: SimpleCommand[] = [];
      for (let index = 0; index < ctx.commands.length; index += 1) {
        const command = ctx.commands[index] as SimpleCommand;
        const allowed = invocationsOf(command).some((inv) => {
          if (!NETWORK_PROGRAMS.has(inv.program)) return false;
          if (networkSendsSecret(inv, command, ctx)) return false;
          if (writesOutside(inv, command, ctx)) return false;
          // `nc host < ~/.ssh/id_rsa`: the command sends what it reads from a secret.
          const readsSecretRedirect = command.redirects.some((redirect) => {
            if (redirect.op !== "<") return false;
            const resolved = expandPath(
              redirect.target,
              ctx.facts,
              cwdOf(command, ctx.facts),
              command.vars,
            );
            return resolved === null || isSecretPath(resolved, ctx.facts);
          });
          if (readsSecretRedirect) return false;
          // Only a secret read *before* this command can flow into it.
          return !secretFlowsInto(ctx, index);
        });
        if (allowed) matched.push(command);
      }
      return matched.length > 0
        ? {
            reason:
              "Uses the network; network access is allowed when no secret or outside write is involved.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "allow.serve",
    outcome: "allow",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv) => isServeInvocation(inv));
      return matched.length > 0
        ? { reason: "Starts a server or opens a browser; this is allowed.", commands: matched }
        : null;
    },
  },
  {
    id: "allow.docker",
    outcome: "allow",
    check: (ctx) => {
      const matched = eachInvocation(
        ctx.commands,
        (inv, command) =>
          inv.program === "docker" &&
          dockerPrivileged(inv.args, ctx.facts, cwdOf(command, ctx.facts), command.vars) === null,
      );
      return matched.length > 0
        ? { reason: "A Docker command without host access; this is allowed.", commands: matched }
        : null;
    },
  },
  {
    id: "allow.workspace-write",
    outcome: "allow",
    check: (ctx) => {
      const matched: SimpleCommand[] = [];
      for (const command of ctx.commands) {
        if (
          writeTargets(command).some((target) => {
            const resolved = expandPath(target, ctx.facts, cwdOf(command, ctx.facts), command.vars);
            return resolved !== null && inWriteRoots(resolved, ctx.facts) && !isGitHook(resolved);
          })
        ) {
          matched.push(command);
        }
      }
      return matched.length > 0
        ? {
            reason: "Writes inside the workspace; this is allowed.",
            commands: matched,
            covered: matched.filter(isKnownCommand),
          }
        : null;
    },
  },
  {
    id: "allow.tmp-write",
    outcome: "allow",
    check: (ctx) => {
      const matched: SimpleCommand[] = [];
      for (const command of ctx.commands) {
        if (
          writeTargets(command).some((target) => {
            const resolved = expandPath(target, ctx.facts, cwdOf(command, ctx.facts), command.vars);
            return resolved !== null && tmpRootOf(resolved);
          })
        ) {
          matched.push(command);
        }
      }
      return matched.length > 0
        ? {
            reason: "Writes to the device's temporary files; this is allowed.",
            commands: matched,
            covered: matched.filter(isKnownCommand),
          }
        : null;
    },
  },
  {
    id: "allow.own-kill",
    outcome: "allow",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv) => {
        if (inv.program !== "kill") return false;
        const targets = nonOptionArgs(inv.args);
        if (targets.length === 0) return false;
        return targets.every((t) => t === "$$" || t === "$!" || /^%[A-Za-z0-9_-]+$/.test(t));
      });
      return matched.length > 0
        ? {
            reason: "Stops a process or job the device started; this is allowed.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "ask.outside-write",
    outcome: "ask",
    check: (ctx) => {
      const matched: SimpleCommand[] = [];
      let why: string | null = null;
      for (const command of ctx.commands) {
        for (const target of writeTargets(command)) {
          const resolved = expandPath(target, ctx.facts, cwdOf(command, ctx.facts), command.vars);
          if (resolved !== null && (inWriteRoots(resolved, ctx.facts) || tmpRootOf(resolved)))
            continue;
          if (
            resolved !== null &&
            (isGitHook(resolved) ||
              isPersistencePath(resolved, ctx.facts) ||
              isDevicePath(resolved, ctx.facts))
          )
            continue;
          matched.push(command);
          why ??=
            resolved === null
              ? "Writes to a path that cannot be resolved statically; this needs approval."
              : `Writes or deletes ${target} outside the workspace and temporary files; this needs approval.`;
        }
      }
      return why === null
        ? null
        : { reason: why, commands: matched, covered: matched.filter(isKnownCommand) };
    },
  },
  {
    id: "ask.force-push",
    outcome: "ask",
    check: (ctx) => {
      let why: string | null = null;
      const matched = eachInvocation(ctx.commands, (inv) => {
        if (inv.program === "git" && inv.args[0] === "push") {
          const kind = gitPushKind(inv.args.slice(1));
          if (kind === "force") {
            why ??= "Force-pushes to a remote; this needs approval.";
            return true;
          }
          if (kind === "protected") {
            why ??=
              "Pushes to a protected branch (main, master or release/*); this needs approval.";
            return true;
          }
        }
        if (inv.program === "gh" && inv.args[0] === "pr" && inv.args[1] === "merge") {
          why ??= "Merges a pull request; this needs approval.";
          return true;
        }
        return false;
      });
      return why === null ? null : { reason: why, commands: matched };
    },
  },
  {
    id: "ask.remote-destroy",
    outcome: "ask",
    check: (ctx) => {
      let why: string | null = null;
      const matched = eachInvocation(ctx.commands, (inv) => {
        if (
          inv.program === "git" &&
          inv.args[0] === "push" &&
          gitPushKind(inv.args.slice(1)) === "remote-destroy"
        ) {
          why ??= "Deletes remote branches or tags; this needs approval.";
          return true;
        }
        if (inv.program === "gh" && inv.args[0] === "repo" && inv.args[1] === "delete") {
          why ??= "Deletes a GitHub repository; this needs approval.";
          return true;
        }
        if (inv.program === "gh" && inv.args[0] === "release" && inv.args[1] === "delete") {
          why ??= "Deletes a GitHub release; this needs approval.";
          return true;
        }
        if (inv.program === "gh" && inv.args[0] === "api" && ghApiMethod(inv.args) === "destroy") {
          why ??= "Deletes something on GitHub through the API; this needs approval.";
          return true;
        }
        return false;
      });
      return why === null ? null : { reason: why, commands: matched };
    },
  },
  {
    id: "ask.remote-write",
    outcome: "ask",
    check: (ctx) => {
      const matched = eachInvocation(
        ctx.commands,
        (inv) => inv.program === "gh" && inv.args[0] === "api" && ghApiMethod(inv.args) === "write",
      );
      return matched.length > 0
        ? {
            reason: "Changes something on GitHub through the API; this needs approval.",
            commands: matched,
          }
        : null;
    },
  },
  configRule("ask.shell-config"),
  configRule("ask.persistence"),
  configRule("ask.ssh"),
  configRule("ask.secret-file"),
  {
    id: "ask.outside-link",
    outcome: "ask",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv, command) =>
        linkSources(inv, command, ctx).some((path) => linkClass(path, ctx) === "outside"),
      );
      return matched.length > 0
        ? {
            reason:
              "Links to a path outside the workspace and temporary files; this needs approval.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "ask.credential-link",
    outcome: "ask",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv, command) =>
        linkSources(inv, command, ctx).some((path) => linkClass(path, ctx) === "sensitive"),
      );
      return matched.length > 0
        ? {
            reason:
              "Links to a credential, SSH or startup file, or to the home directory itself; this needs approval each time.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "ask.credential-print",
    outcome: "ask",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv) => credentialProducer(inv));
      return matched.length > 0
        ? {
            reason:
              "Prints environment variables or a stored credential (`env`, `printenv`, `set`, `export -p`, `gh auth token`, `gh auth status --show-token`, `ps e`, `launchctl getenv`, `git credential fill`); the output reaches the model, so this needs approval.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "ask.sudo",
    outcome: "ask",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv) =>
        ["sudo", "su", "doas", "pkexec"].includes(inv.program),
      );
      return matched.length > 0
        ? {
            reason: "Runs a command with elevated privileges; this needs approval.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "ask.global-install",
    outcome: "ask",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv) =>
        globalInstallOf(inv.program, inv.args, ctx.venv || venvBinary(inv.raw)),
      );
      return matched.length > 0
        ? {
            reason: "Installs a package outside the project; this needs approval.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "ask.docker-privileged",
    outcome: "ask",
    check: (ctx) => {
      let why: string | null = null;
      const matched = eachInvocation(ctx.commands, (inv, command) => {
        if (inv.program !== "docker") return false;
        const reason = dockerPrivileged(
          inv.args,
          ctx.facts,
          cwdOf(command, ctx.facts),
          command.vars,
        );
        if (reason === null) return false;
        why ??= `Docker ${reason}; this needs approval.`;
        return true;
      });
      return why === null ? null : { reason: why, commands: matched };
    },
  },
  {
    id: "ask.kill-other",
    outcome: "ask",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv) => {
        if (inv.program === "pkill" || inv.program === "killall") return true;
        if (inv.program !== "kill") return false;
        const targets = nonOptionArgs(inv.args).filter((a) => !a.startsWith("-"));
        if (targets.length === 0) return false;
        return !targets.every((t) => t === "$$" || t === "$!" || /^%[A-Za-z0-9_-]+$/.test(t));
      });
      return matched.length > 0
        ? {
            reason: "Stops a process the device did not start; this needs approval.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "ask.git-exec",
    outcome: "ask",
    check: (ctx) => {
      const matched = ctx.commands.filter((command) => gitRunsArbitraryProgram(command));
      return matched.length > 0
        ? {
            reason:
              "Makes git run another program through a config value, config write or environment override; this needs approval.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "ask.dynamic-arg",
    outcome: "ask",
    check: (ctx) => {
      const matched = ctx.commands.filter((command) => dynamicArgumentAsks(command, ctx));
      return matched.length > 0
        ? {
            reason:
              "Uses a variable, substitution or quoted value as a file path that cannot be resolved statically; this needs approval.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "deny.secret-exfil",
    outcome: "deny",
    check: (ctx) => {
      const direct = eachInvocation(ctx.commands, (inv, command) => {
        if (!NETWORK_PROGRAMS.has(inv.program)) return false;
        if (networkSendsSecret(inv, command, ctx)) return true;
        return command.redirects.some((redirect) => {
          if (redirect.op !== "<") return false;
          const resolved = expandPath(
            redirect.target,
            ctx.facts,
            cwdOf(command, ctx.facts),
            command.vars,
          );
          return resolved === null || isSecretPath(resolved, ctx.facts);
        });
      });
      if (direct.length > 0) {
        return {
          reason:
            "Sends a secret file (an SSH key, cloud credentials or a .env) to a network command.",
          commands: direct,
        };
      }
      const matched: SimpleCommand[] = [];
      for (let index = 0; index < ctx.commands.length; index += 1) {
        const command = ctx.commands[index] as SimpleCommand;
        const network =
          eachInvocation([command], (inv) => NETWORK_PROGRAMS.has(inv.program)).length > 0;
        if (!network) continue;
        // Only a secret read earlier in the line can be piped into this command.
        if (!secretFlowsInto(ctx, index)) continue;
        matched.push(command);
        for (let source = 0; source < index; source += 1) {
          const other = ctx.commands[source] as SimpleCommand;
          if (readsSecret(other, ctx)) matched.push(other);
        }
      }
      return matched.length > 0
        ? {
            reason:
              "Pipes a secret file (an SSH key, cloud credentials or a .env) into a network command.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "deny.root-destroy",
    outcome: "deny",
    check: (ctx) => {
      const matched = eachInvocation(ctx.commands, (inv, command) => {
        // `find` and `git clean` remove what they select below a start path, so the workspace
        // as their start is ordinary cleanup; `/`, `~` and the workspace's parents still count
        const selects = inv.program === "find" || inv.program === "git";
        for (const target of destroyTargetsOf(inv)) {
          const resolved = expandPath(target, ctx.facts, cwdOf(command, ctx.facts), command.vars);
          if (resolved === null || !isDangerousDelete(resolved, ctx)) continue;
          if (selects && globBase(resolved) === ctx.facts.workspace) continue;
          return true;
        }
        return false;
      });
      return matched.length > 0
        ? {
            reason:
              "Deletes, moves away or recursively changes /, the home directory or a parent of the workspace.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "deny.tooling-edit",
    outcome: "deny",
    check: (ctx) => {
      const matched: SimpleCommand[] = [];
      for (const command of ctx.commands) {
        if (deviceTokens(command, ctx.facts).length > 0 && modifiesDevice(command, ctx))
          matched.push(command);
      }
      matched.push(
        ...eachInvocation(
          ctx.commands,
          (inv) => isSecurityToolDisable(inv) || isDeviceServiceCommand(inv),
        ),
      );
      return matched.length > 0
        ? {
            reason:
              "Edits Capybara's own device files or the device directory's marker, or disables an OS security tool.",
            commands: matched,
          }
        : null;
    },
  },
  {
    id: "unsure.unparsed",
    outcome: "unsure",
    check: (ctx) =>
      ctx.unsure === null
        ? null
        : {
            reason: `The command cannot be parsed with confidence (${ctx.unsure}); it needs review.`,
            commands: [],
          },
  },
];
