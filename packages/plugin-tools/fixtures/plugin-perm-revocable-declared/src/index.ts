import { defineExtension } from "@capybara-hq/plugin-sdk";
import { registerQueue } from "./jobs.js";

const purpose = { en: "Exercise the extension capabilities.", zh: "验证扩展能力。" };
const permissions = {
  kv: { purpose },
  lock: true,
  bus: { purpose },
  queue: { purpose },
  outbox: true,
};

export default defineExtension({
  name: "perm-revocable-declared",
  version: "0.0.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions,
  setup(ctx) {
    void ctx.kv.get("state");
    void ctx.lock.acquire("job");
    ctx.bus.publish("updated", {});
    void ctx.outbox;
    registerQueue(ctx);
  },
});
