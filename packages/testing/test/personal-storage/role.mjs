// One real API kernel per container. The private stdin channel carries configuration
// and commands so no extra network listener or environment credentials are needed.
import { Server } from "node:http";
import { createInterface } from "node:readline";
import {
  createLogger,
  ExtensionRegistry,
  KERNEL_ISOLATION_TEST_SEAMS,
  KernelConfigSchema,
  kernelAppHttp,
  kernelAppPort,
  startKernelApp,
} from "@capybara-hq/kernel";
import { isolationTestSeams } from "../../dist/isolation/kernel.js";
import { replicaOps } from "../../dist/isolation/replica-ops.js";
import { login } from "../../dist/kernel-helpers.js";
import { commandFailure, refusal, roleFailure } from "./diagnostics.ts";

const store = "object-store-s3";
const reply = (value) => process.stdout.write(`PS6 ${JSON.stringify(value)}\n`);
const lines = createInterface({ input: process.stdin });
let listened = false;
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  listened = true;
  return listen.apply(this, args);
};
let app, ops, admin;
for await (const line of lines) {
  const { op, arg } = JSON.parse(line);
  try {
    if (op === "start") {
      let phase = "config";
      let setup;

      try {
        const config = KernelConfigSchema.parse(arg.config);
        const seams = isolationTestSeams({ net: arg.net }, [store]);
        phase = "startup";
        app = await startKernelApp(config, {
          env: {},
          logger: createLogger("error", {
            write(line) {
              // Activation failures can be folded into a generic startup refusal.
              const record = JSON.parse(line);
              if (record.msg === "installed extension not loaded" && record.plugin === store)
                setup = roleFailure(record.err, "extension setup");
            },
          }),
          bootstrap: { dir: "/bootstrap" },
          [KERNEL_ISOLATION_TEST_SEAMS]: seams,
        });
      } catch (error) {
        reply({
          value: { refusal: refusal(error?.message) ?? roleFailure(error, phase), setup, listened },
        });
        break;
      }
      ops = replicaOps(app);
      reply({ value: { port: kernelAppPort(app), listened } });
    } else if (op === "admission") {
      const instance = app.get(ExtensionRegistry).current(store);
      reply({
        value: {
          tier: ops.tier(store),
          digest: instance?.personalStorage?.treeDigest,
          ready: instance?.storageReady?.(),
        },
      });
    } else if (op === "login") {
      admin = await login({ http: kernelAppHttp(app) }, "ps6-admin", arg);
      reply({ value: true });
    } else if (op === "revoke") {
      const response = await admin({
        method: "POST",
        url: "/api/v1/admin/extension-permissions/object-store-s3/revoke",
        payload: { revision: arg, reason: "PS6 mid-transfer revocation" },
      });
      reply({ value: response.statusCode });
    } else if (op === "objects") {
      reply({ value: await ops.run("objects", [arg]) });
    } else throw new Error("Unexpected replica command");
  } catch (error) {
    reply({ error: commandFailure(error) });
  }
}
