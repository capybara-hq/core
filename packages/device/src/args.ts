import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { DEVICE_SERVICE_ID_RE, KEY_FINGERPRINT_RE } from "@capybara-hq/plugin-sdk";
import { PROMPT_ID_RE } from "./consent/prompts-queue.js";

/** A parsed command line. */
export type Command =
  | {
      command: "login";
      url: string;
      browser: boolean;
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
  /** Whether approved calls may run outside the sandbox on this machine, for one connection. */
  | {
      command: "outside-sandbox";
      action: "on" | "off" | "never" | "status";
      /** `on --yes`: no confirmation on the terminal (a script, or no terminal). */
      yes?: true;
      connection?: string;
    }
  /** The questions queued for the machine's owner (headless, or a dialog nobody answered). */
  | { command: "prompts"; action: "list"; connection?: string }
  | {
      command: "prompts";
      action: "allow" | "deny";
      id: string;
      /** `allow --yes`: no confirmation on the terminal (a script, or no terminal). */
      yes?: true;
      connection?: string;
    }
  /** The signing keys pinned for one connection (§5.4). */
  | { command: "keys"; action: "list"; connection?: string }
  | { command: "keys"; action: "add"; browser: boolean; connection?: string }
  | { command: "keys"; action: "remove"; fingerprint: string; connection?: string }
  | { command: "help" };

export const USAGE = `Usage:
  Every command but login takes [-c|--connection <connection>]; with several connections name
  one: a device id, a device name or a host.
  capybara-device login --url <url> [--no-browser] [--json]
                                  Connect this machine: approve the code in the browser;
                                  --json prints one JSON event per line (no browser)
  capybara-device logout [-c <connection>]
                                  Forget one connection's credential on this machine
  capybara-device status [--json] [-c <connection>]
                                  Show this machine's connections (all, or the one named) and,
                                  for one, its consent and approved host services (read only)
  capybara-device start [-c <connection>]
                                  Connect and serve the device
  capybara-device stop [-c <connection>]
                                  Stop the running program
  capybara-device drain [--wait] [--timeout <seconds>] [-c <connection>]
                                  Finish running commands, accept no new ones, then stop;
                                  --wait returns once it has stopped (default limit 600 s)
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
  capybara-device outside-sandbox status [-c <connection>]
                                  Show whether commands approved in conversations may run outside
                                  the sandbox on this computer
  capybara-device outside-sandbox on [--yes] [-c <connection>]
                                  Let them run without the dialog (asks to confirm on the
                                  terminal; --yes confirms without a terminal)
  capybara-device outside-sandbox off|never [-c <connection>]
                                  Ask in a dialog again, or refuse them without asking
  capybara-device prompts list [-c <connection>]
                                  Show the questions waiting on this machine (no display to ask
                                  in, or a dialog nobody answered in time)
  capybara-device prompts allow <id> [--yes] [-c <connection>]
                                  Allow a waiting question: shows what it grants and asks to
                                  confirm (--yes without a terminal); records exactly what it names
  capybara-device prompts deny <id> [-c <connection>]
                                  Drop a waiting question; nothing changes
  capybara-device keys list [-c <connection>]
                                  Show the signing keys pinned here: client names, fingerprints
  capybara-device keys add [--no-browser] [-c <connection>]
                                  Connect signing keys again in the browser (no other question);
                                  replaces the pinned keys, also when every key was lost
  capybara-device keys remove <fingerprint> [-c <connection>]
                                  Unpin a key; the delegations it signed stop working`;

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
        json: { type: "boolean" },
      });
      if (positionals.length > 0) throw new UsageError("login takes no positional arguments");
      if (values.url === undefined || values.url === "") throw new UsageError("login needs --url");
      return {
        command: "login",
        url: String(values.url),
        browser: values["no-browser"] !== true && values.json !== true,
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
    case "outside-sandbox": {
      const { values, positionals } = parse(rest, {
        yes: { type: "boolean" },
        ...CONNECTION_OPTION,
      });
      const connection = connectionOf(values.connection);
      const usage =
        "usage: outside-sandbox status | outside-sandbox on [--yes] | outside-sandbox off | outside-sandbox never";
      const [action, ...extra] = positionals;
      if (extra.length > 0) throw new UsageError(usage);
      if (values.yes === true && action !== "on")
        throw new UsageError("--yes is only for outside-sandbox on");
      if (action === "on" || action === "off" || action === "never" || action === "status")
        return {
          command: "outside-sandbox",
          action,
          ...(values.yes === true && { yes: true as const }),
          ...connection,
        };
      throw new UsageError(usage);
    }
    case "prompts": {
      const { values, positionals } = parse(rest, {
        yes: { type: "boolean" },
        ...CONNECTION_OPTION,
      });
      const connection = connectionOf(values.connection);
      const usage = "usage: prompts list | prompts allow <id> [--yes] | prompts deny <id>";
      const [action, id, ...extra] = positionals;
      if (extra.length > 0) throw new UsageError(usage);
      if (action === "list" && id === undefined && values.yes !== true)
        return { command: "prompts", action: "list", ...connection };
      if ((action === "allow" || action === "deny") && id !== undefined) {
        if (!PROMPT_ID_RE.test(id))
          throw new UsageError(
            `${JSON.stringify(id)} is not a prompt id (see prompts list). ${usage}`,
          );
        if (values.yes === true && action !== "allow")
          throw new UsageError("--yes is only for prompts allow");
        return {
          command: "prompts",
          action,
          id,
          ...(values.yes === true && { yes: true as const }),
          ...connection,
        };
      }
      throw new UsageError(usage);
    }
    case "keys": {
      const { values, positionals } = parse(rest, {
        "no-browser": { type: "boolean" },
        ...CONNECTION_OPTION,
      });
      const connection = connectionOf(values.connection);
      const usage = "usage: keys list | keys add [--no-browser] | keys remove <fingerprint>";
      const [action, arg, ...extra] = positionals;
      if (extra.length > 0) throw new UsageError(usage);
      if (values["no-browser"] === true && action !== "add")
        throw new UsageError("--no-browser is only for keys add");
      if (action === "list" && arg === undefined)
        return { command: "keys", action: "list", ...connection };
      if (action === "add" && arg === undefined)
        return {
          command: "keys",
          action: "add",
          browser: values["no-browser"] !== true,
          ...connection,
        };
      if (action === "remove" && arg !== undefined) {
        if (!KEY_FINGERPRINT_RE.test(arg))
          throw new UsageError(
            `${JSON.stringify(arg)} is not a key fingerprint (see keys list). ${usage}`,
          );
        return { command: "keys", action: "remove", fingerprint: arg, ...connection };
      }
      throw new UsageError(usage);
    }
    default:
      throw new UsageError(`unknown command ${name}`);
  }
}
