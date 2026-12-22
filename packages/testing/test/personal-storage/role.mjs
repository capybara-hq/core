// One real API kernel per container. The private stdin channel carries configuration
// and commands so no extra network listener or environment credentials are needed.
import { channel } from "node:diagnostics_channel";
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
import { commandFailure, holdReply, refusal, roleFailure } from "./diagnostics.ts";

import { RoleEvidence } from "./observations.ts";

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
const multipart = new RoleEvidence();
let observing = false;
channel("capybara.isolation.storage").subscribe((event) => {
  if (observing) multipart.step(event);
});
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
          logger: createLogger("warn", {
            write(line) {
              // Activation failures can be folded into a generic startup refusal.
              const record = JSON.parse(line);
              if (observing) multipart.log(record);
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
      ops = replicaOps(app, undefined, (hold, kind, at) => multipart.observe(hold, kind, at));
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
    } else if (op === "mark") {
      multipart.revoke(performance.now());
      reply({ value: true });
    } else if (op === "revoke") {
      multipart.revoke(performance.now());
      const inventory = await admin({ method: "GET", url: "/api/v1/admin/extension-permissions" });
      if (inventory.statusCode !== 200) throw new Error("Cannot read permission inventory");
      const entry = inventory.json().entries.find((item) => item.plugin === store);
      const generation = entry?.grant?.generation;
      if (
        !Number.isSafeInteger(generation) ||
        generation <= 0 ||
        entry.revision.version !== arg.version ||
        entry.revision.sha512 !== arg.sha512
      )
        throw new Error("Unexpected permission inventory");

      const response = await admin({
        method: "POST",
        url: "/api/v1/admin/extension-permissions/object-store-s3/revoke",
        payload: { revision: entry.revision, generation, reason: "PS6 mid-transfer revocation" },
      });
      reply({ value: response.statusCode });
    } else if (op === "multipart") {
      reply({ value: multipart.report() });
    } else if (op === "objects") {
      if (arg.op === "holdPut") {
        observing = true;
        multipart.start(arg.hold);
      }
      const result = await ops.run("objects", [arg]);
      reply({ value: arg.op === "hold" ? holdReply(result) : result });
    } else throw new Error("Unexpected replica command");
  } catch (error) {
    reply({ error: commandFailure(error) });
  }
}
