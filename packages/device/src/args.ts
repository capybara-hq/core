import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { DEVICE_SERVICE_ID_RE } from "@capybara-hq/plugin-sdk";
import type { DeviceNetworkMode } from "@capybara-hq/plugin-sdk/device-protocol";
import { PROMPT_ID_RE } from "./consent/prompts-queue.js";
import type { ProjectReach } from "./exec/read-model.js";
import { isKeepAwakeMode, type KeepAwakeMode } from "./state.js";

export type DeviceMode = "os" | "docker";

/** A parsed command line. */
export type Command =
  | {
      command: "login";
      url: string;
      browser: boolean;
      dir?: string;
      /** `--mode`; absent when not given (a new connection then runs in `os` mode). */
      mode?: DeviceMode;
      /** `--json`: one JSON event per line on stdout (implies `--no-browser`). */
      json?: true;
    }
  | { command: "logout"; connection?: string }
  | { command: "status"; json: boolean; connection?: string }
  | { command: "start"; connection?: string }
  | { command: "stop"; connection?: string }
  | {
      command: "drain";
      connection?: string;
      /** `--wait`: wait until the program has exited. */
      wait?: true;
      /** `--timeout <seconds>` with `--wait` (default 600). */
      timeoutSeconds?: number;
    }
  | { command: "policy"; action: "show"; connection?: string }
  | {
      command: "policy";
      connection?: string;
      action: "set" | "add" | "remove";
      key: string;
      value: string;
    }
  | { command: "ceiling"; action: "show"; json?: true; connection?: string }
  | {
      command: "ceiling";
      action: "set";
      connection?: string;
      /** `--outside-sandbox on|off`; absent keeps the current value. */
      outsideSandbox?: boolean;
      /** `--network open|allowlist`; absent keeps the current value. */
      network?: DeviceNetworkMode;
      /** `--project-reach machine|paths|workspace`; absent keeps the current value. */
      projectReach?: ProjectReach;
      /** `--yes`: confirms a widening without asking. */
      yes?: true;
    }
  | { command: "keep-awake"; action: "show"; json?: true; connection?: string }
  | {
      command: "keep-awake";
      action: "set";
      connection?: string;
      mode: KeepAwakeMode;
      /** `--yes`: confirms keeping the computer awake more often without asking. */
      yes?: true;
      json?: true;
    }
  | {
      command: "service";
      connection?: string;
      action: "install" | "uninstall" | "start" | "stop" | "restart" | "status";
      /** `service status --json`. */
      json?: true;
    }
  /** Host device services: the owner's consent for one connection (device registration). */
  | { command: "services"; action: "list" | "enable"; connection?: string }
  | {
      command: "services";
      action: "revoke";
      /** `<extension>.<service>`. */
      key: string;
      all?: undefined;
      connection?: string;
    }
  /** `services revoke --all`: host services off, every approval removed. */
  | { command: "services"; action: "revoke"; all: true; connection?: string }
  /** The questions a headless machine queued for its owner. */
  | { command: "prompts"; action: "list"; connection?: string }
  | { command: "prompts"; action: "allow" | "deny"; id: string; connection?: string }
  | { command: "help" };

export const USAGE = `Usage:
  Every command but login takes [-c|--connection <connection>]; with several connections name
  one: a device id, a device name or a host.
  capybara-device login --url <url> [--no-browser] [--dir <path>] [--mode os|docker] [--json]
                                  Connect this machine: approve the code in the browser;
                                  --json prints one JSON event per line (no browser)
  capybara-device logout [-c <connection>]
                                  Forget one connection's credential on this machine
  capybara-device status [--json] [-c <connection>]
                                  Show this machine's connections (all, or the one named)
  capybara-device start [-c <connection>]
                                  Connect and serve the device
  capybara-device stop [-c <connection>]
                                  Stop the running program
  capybara-device drain [--wait] [--timeout <seconds>] [-c <connection>]
                                  Finish running commands, accept no new ones, then stop;
                                  --wait returns once it has stopped (default limit 600 s)
  capybara-device ceiling show [--json] [-c <connection>]
                                  Show this machine's owner ceiling (outside the sandbox, network,
                                  project reach)
  capybara-device ceiling set [--outside-sandbox on|off] [--network open|allowlist]
                              [--project-reach machine|paths|workspace] [--yes] [-c <connection>]
                                  Change the owner ceiling (at least one field; the others stay);
                                  widening needs --yes or a y at the prompt
  capybara-device keep-awake [show | off | while-busy | connected] [--yes] [--json] [-c <connection>]
                                  Show or set when this computer is kept awake; raising it
                                  needs --yes or a y at the prompt
  capybara-device policy [show] [-c <connection>]
                                  Show the local policy
  capybara-device policy set <key> <value> [-c <connection>]
                                  Replace one field (cpu, memoryMb, allowCredentials, projectPaths)
  capybara-device policy add|remove allowedDomains <host> [-c <connection>]
                                  Allow or stop allowing a domain on the sandbox allowlist
  capybara-device policy add|remove allowCredentials <name> [-c <connection>]
                                  Allow or stop allowing a credential for restricted work
  capybara-device policy add|remove|set projectPaths <dir>[,<dir>...] [-c <connection>]
                                  Add, remove or replace project paths the paths reach reads
                                  (comma-separated, so a path containing a comma cannot be added)
  capybara-device service install|uninstall [-c <connection>]
                                  Run at login as a user service, or remove it
  capybara-device service start|stop|restart [-c <connection>]
                                  Start, stop or restart the login service
  capybara-device service status [--json] [-c <connection>]
                                  Report whether the login service is loaded, what is running,
                                  and whether it is older than the installed program
  capybara-device services list [-c <connection>]
                                  Show whether trusted platform plugins may run programs here as
                                  you, and the host services approved for the connection
  capybara-device services enable [-c <connection>]
                                  Let trusted platform plugins ask to run programs here as you
                                  (each service still asks in a dialog the first time)
  capybara-device services revoke <extension>.<service> | --all [-c <connection>]
                                  Remove a host service's approval, or turn host services off and
                                  remove every approval; what runs stops
  capybara-device prompts list [-c <connection>]
                                  Show the questions waiting on this machine (no display to ask in)
  capybara-device prompts allow|deny <id> [-c <connection>]
                                  Answer a waiting question; allow records exactly what it names`;

/** Thrown for a bad command line; the message is shown with the usage. */
export class UsageError extends Error {}

function parse<const O extends ParseArgsOptionsConfig>(argv: string[], options: O) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

const CONNECTION_OPTION = { connection: { type: "string", short: "c" } } as const;

/** `--connection` / `-c`: absent, or a non-empty selector. */
function connectionOf(value: string | undefined): { connection?: string } {
  if (value === undefined) return {};
  if (value === "") throw new UsageError("--connection needs a device id, device name or host");
  return { connection: value };
}

/** Parses `argv` (without the node and script entries); throws {@link UsageError}. */
export function parseCommandLine(argv: string[]): Command {
  const [name, ...rest] = argv;
  if (name === undefined || name === "help" || name === "--help" || name === "-h") {
    return { command: "help" };
  }
  const noArgs = (command: "logout" | "start" | "stop"): Command => {
    const { values, positionals } = parse(rest, { ...CONNECTION_OPTION });
    if (positionals.length > 0) throw new UsageError(`${command} takes no arguments`);
    return { command, ...connectionOf(values.connection) };
  };
  switch (name) {
    case "login": {
      const { values, positionals } = parse(rest, {
        url: { type: "string" },
        "no-browser": { type: "boolean" },
        dir: { type: "string" },
        mode: { type: "string" },
        json: { type: "boolean" },
      });
      if (positionals.length > 0) throw new UsageError("login takes no positional arguments");
      if (values.url === undefined || values.url === "") throw new UsageError("login needs --url");
      const mode = values.mode;
      if (mode !== undefined && mode !== "os" && mode !== "docker") {
        throw new UsageError("--mode must be os or docker");
      }
      return {
        command: "login",
        url: String(values.url),
        browser: values["no-browser"] !== true && values.json !== true,
        ...(values.dir !== undefined && { dir: String(values.dir) }),
        ...(mode !== undefined && { mode }),
        ...(values.json === true && { json: true as const }),
      };
    }
    case "status": {
      const { values, positionals } = parse(rest, {
        json: { type: "boolean" },
        ...CONNECTION_OPTION,
      });
      if (positionals.length > 0) throw new UsageError("status takes no arguments");
      return { command: "status", json: values.json === true, ...connectionOf(values.connection) };
    }
    case "logout":
    case "start":
    case "stop":
      return noArgs(name);
    case "drain": {
      const { values, positionals } = parse(rest, {
        wait: { type: "boolean" },
        timeout: { type: "string" },
        ...CONNECTION_OPTION,
      });
      const connection = connectionOf(values.connection);
      if (positionals.length > 0) throw new UsageError("drain takes no positional arguments");
      if (values.timeout !== undefined && values.wait !== true) {
        throw new UsageError("--timeout needs --wait");
      }
      if (values.wait !== true) return { command: "drain", ...connection };
      if (values.timeout === undefined) return { command: "drain", wait: true, ...connection };
      const seconds = Number(values.timeout);
      if (!Number.isInteger(seconds) || seconds < 1) {
        throw new UsageError("--timeout must be a whole number of seconds, at least 1");
      }
      return { command: "drain", wait: true, timeoutSeconds: seconds, ...connection };
    }
    case "policy": {
      const { values, positionals } = parse(rest, { ...CONNECTION_OPTION });
      const connection = connectionOf(values.connection);
      const [action, key, value, ...extra] = positionals;
      if (action === undefined) return { command: "policy", action: "show", ...connection };
      if (action === "show" && key === undefined && extra.length === 0) {
        return { command: "policy", action: "show", ...connection };
      }
      if (
        (action === "set" || action === "add" || action === "remove") &&
        key !== undefined &&
        value !== undefined &&
        extra.length === 0
      ) {
        return { command: "policy", action, key, value, ...connection };
      }
      throw new UsageError("usage: policy [show | set <key> <value> | add|remove <key> <value>]");
    }
    case "ceiling": {
      const { values, positionals } = parse(rest, {
        "outside-sandbox": { type: "string" },
        network: { type: "string" },
        "project-reach": { type: "string" },
        "full-access": { type: "string" },
        yes: { type: "boolean", short: "y" },
        json: { type: "boolean" },
        ...CONNECTION_OPTION,
      });
      const connection = connectionOf(values.connection);
      const [action, ...extra] = positionals;
      const usage =
        "usage: ceiling show | ceiling set [--outside-sandbox on|off] [--network open|allowlist] " +
        "[--project-reach machine|paths|workspace] [--yes]";
      if (values["full-access"] !== undefined)
        throw new UsageError(
          `--full-access is gone: Full access always runs in the sandbox now; use --outside-sandbox on|off. ${usage}`,
        );
      if (extra.length > 0) throw new UsageError(usage);
      const outside = values["outside-sandbox"];
      const network = values.network;
      const reach = values["project-reach"];
      if (action === "show" || action === undefined) {
        if (outside !== undefined || network !== undefined || reach !== undefined)
          throw new UsageError(usage);
        return {
          command: "ceiling",
          action: "show",
          ...(values.json === true && { json: true as const }),
          ...connection,
        };
      }
      if (action !== "set") throw new UsageError(usage);
      if (values.json === true) throw new UsageError(usage);
      if (outside === undefined && network === undefined && reach === undefined)
        throw new UsageError(usage);
      if (outside !== undefined && outside !== "on" && outside !== "off")
        throw new UsageError(usage);
      if (network !== undefined && network !== "open" && network !== "allowlist")
        throw new UsageError(usage);
      if (reach !== undefined && reach !== "machine" && reach !== "paths" && reach !== "workspace")
        throw new UsageError(usage);
      return {
        command: "ceiling",
        action: "set",
        ...(outside !== undefined && { outsideSandbox: outside === "on" }),
        ...(network !== undefined && { network }),
        ...(reach !== undefined && { projectReach: reach }),
        ...(values.yes === true && { yes: true as const }),
        ...connection,
      };
    }
    case "keep-awake": {
      const { values, positionals } = parse(rest, {
        yes: { type: "boolean", short: "y" },
        json: { type: "boolean" },
        ...CONNECTION_OPTION,
      });
      const connection = connectionOf(values.connection);
      const usage = "usage: keep-awake [show | off | while-busy | connected] [--yes] [--json]";
      const [action, ...extra] = positionals;
      if (extra.length > 0) throw new UsageError(usage);
      const json = { ...(values.json === true && { json: true as const }), ...connection };
      if (action === undefined || action === "show") {
        if (values.yes === true) throw new UsageError(usage);
        return { command: "keep-awake", action: "show", ...json };
      }
      if (!isKeepAwakeMode(action)) throw new UsageError(usage);
      return {
        command: "keep-awake",
        action: "set",
        mode: action,
        ...(values.yes === true && { yes: true as const }),
        ...json,
      };
    }
    case "service": {
      const { values, positionals } = parse(rest, {
        json: { type: "boolean" },
        ...CONNECTION_OPTION,
      });
      const [action, ...extra] = positionals;
      if (values.json === true && action !== "status") {
        throw new UsageError("--json is only for service status");
      }
      if (
        (action === "install" ||
          action === "uninstall" ||
          action === "start" ||
          action === "stop" ||
          action === "restart" ||
          action === "status") &&
        extra.length === 0
      ) {
        return {
          command: "service",
          action,
          ...(values.json === true && { json: true as const }),
          ...connectionOf(values.connection),
        };
      }
      throw new UsageError("usage: service install|uninstall|start|stop|restart|status");
    }
    case "services": {
      const { values, positionals } = parse(rest, {
        all: { type: "boolean" },
        ...CONNECTION_OPTION,
      });
      const connection = connectionOf(values.connection);
      const usage =
        "usage: services list | services enable | services revoke <extension>.<service> | services revoke --all";
      const [action, key, ...extra] = positionals;
      if (extra.length > 0) throw new UsageError(usage);
      if ((action === "list" || action === "enable") && key === undefined && values.all !== true)
        return { command: "services", action, ...connection };
      if (action === "revoke") {
        if (values.all === true) {
          if (key !== undefined) throw new UsageError(usage);
          return { command: "services", action: "revoke", all: true, ...connection };
        }
        if (key === undefined) throw new UsageError(usage);
        if (!DEVICE_SERVICE_ID_RE.test(key))
          throw new UsageError(
            `${JSON.stringify(key)} is not a host service: name it <extension>.<service>. ${usage}`,
          );
        return { command: "services", action: "revoke", key, ...connection };
      }
      throw new UsageError(usage);
    }
    case "prompts": {
      const { values, positionals } = parse(rest, { ...CONNECTION_OPTION });
      const connection = connectionOf(values.connection);
      const usage = "usage: prompts list | prompts allow <id> | prompts deny <id>";
      const [action, id, ...extra] = positionals;
      if (extra.length > 0) throw new UsageError(usage);
      if (action === "list" && id === undefined)
        return { command: "prompts", action: "list", ...connection };
      if ((action === "allow" || action === "deny") && id !== undefined) {
        if (!PROMPT_ID_RE.test(id))
          throw new UsageError(
            `${JSON.stringify(id)} is not a prompt id (see prompts list). ${usage}`,
          );
        return { command: "prompts", action, id, ...connection };
      }
      throw new UsageError(usage);
    }
    default:
      throw new UsageError(`unknown command ${name}`);
  }
}
