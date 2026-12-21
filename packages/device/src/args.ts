import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
/** A parsed command line. */
export type Command =
  | {
      command: "login";
      url: string;
      browser: boolean;
      /** `--json`: one JSON event per line on stdout (implies `--no-browser`). */
      json?: true;
    }
  | { command: "logout"; connection?: string; cancel?: true }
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
  | { command: "services"; action: "revoke"; all: true; connection?: string }
  /** Whether approved calls may run outside the sandbox on this machine, for one connection. */
  | {
      command: "outside-sandbox";
      action: "on" | "off" | "status";
      /** `on --yes`: no confirmation on the terminal (a script, or no terminal). */
      yes?: true;
      connection?: string;
    }
  | { command: "help" };

export const USAGE = `Usage:
  Every command but login takes [-c|--connection <connection>]; with several connections name
  one: a device id, a device name or a host.
  capybara-device login --url <url> [--no-browser] [--json]
                                  Connect this machine: approve the code in the browser;
                                  --json prints one JSON event per line (no browser)
  capybara-device logout [--cancel] [-c <connection>]
                                  Stop one connection's work, give its credential up and forget
                                  it on this machine; a logout that stopped part way resumes;
                                  --cancel closes one that has not given the credential up yet
  capybara-device status [--json] [-c <connection>]
                                  Show this machine's connections (all, or the one named) and,
                                  for one, its local limits (read only)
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
  capybara-device doctor [--json] [-c <connection>]
                                  Diagnose the login service and its Node runtime
  capybara-device service status [--json] [-c <connection>]
                                  Report whether the login service is loaded, what is running,
                                  and whether it is older than the installed program
  capybara-device services list|enable|revoke --all [-c <connection>]
                                  Show, enable or disable host services on this machine
  capybara-device outside-sandbox status|on [--yes]|off [-c <connection>]
                                  Show, enable or disable execution outside the sandbox`;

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
  const noArgs = (command: "start" | "stop"): Command => {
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
    case "logout": {
      const { values, positionals } = parse(rest, {
        cancel: { type: "boolean" },
        ...CONNECTION_OPTION,
      });
      if (positionals.length > 0) throw new UsageError("logout takes no arguments");
      return {
        command: "logout",
        ...connectionOf(values.connection),
        ...(values.cancel === true && { cancel: true as const }),
      };
    }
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
    case "doctor":
      return parseCommandLine(["service", "status", ...rest]);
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
      const usage = "usage: services list | services enable | services revoke --all";
      const [action, key, ...extra] = positionals;
      if (extra.length > 0) throw new UsageError(usage);
      if ((action === "list" || action === "enable") && key === undefined && values.all !== true)
        return { command: "services", action, ...connection };
      if (action === "revoke") {
        if (values.all === true) {
          if (key !== undefined) throw new UsageError(usage);
          return { command: "services", action: "revoke", all: true, ...connection };
        }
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
        "usage: outside-sandbox status | outside-sandbox on [--yes] | outside-sandbox off";
      const [action, ...extra] = positionals;
      if (extra.length > 0) throw new UsageError(usage);
      if (values.yes === true && action !== "on")
        throw new UsageError("--yes is only for outside-sandbox on");
      if (action === "on" || action === "off" || action === "status")
        return {
          command: "outside-sandbox",
          action,
          ...(values.yes === true && { yes: true as const }),
          ...connection,
        };
      throw new UsageError(usage);
    }
    default:
      throw new UsageError(`unknown command ${name}`);
  }
}
