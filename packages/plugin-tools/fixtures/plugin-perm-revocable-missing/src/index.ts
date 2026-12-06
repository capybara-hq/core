import { defineExtension } from "@capybara-hq/plugin-sdk";
import { registerQueue as register } from "./jobs.js";

export default defineExtension({
  name: "perm-revocable-missing",
  version: "0.0.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: { bus: false },
  setup(context) {
    const alias = context;
    useLock(alias);
    void context["kv"].get("state"); // FLAG
    useBus(context.bus); // FLAG
    // capybara:allow-dynamic-permission This binding reads a known capability.
    const { outbox } = context; // FLAG
    void outbox;
    register(context);
  },
  dispose({ lock }) { // FLAG
    void lock;
  },
});

function useLock(context) {
  void context.lock.acquire("job"); // FLAG
}

function useBus(bus) {
  bus.publish("updated", {});
}
