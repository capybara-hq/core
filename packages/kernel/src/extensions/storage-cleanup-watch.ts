import pg from "pg";
import { KERNEL_APPLICATION_NAME } from "../db/pool.js";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import type { CleanupSubscription } from "./isolated/cleanup-guard.js";

/** One primary session per serving profile. Never reconnect an existing owner. */
export function listenForStorageFences(config: KernelConfigService): CleanupSubscription {
  const events = new EventTarget();
  const client = new pg.Client({
    connectionString: config.get().db.url,
    application_name: `${KERNEL_APPLICATION_NAME}-storage-fences`,
    connectionTimeoutMillis: 1500,
    query_timeout: 1500,
    keepAlive: true,
  });
  let closed = false;
  const lost = () => {
    if (!closed) events.dispatchEvent(new Event("lost"));
  };
  const off = config.onChange((_next, changed) => {
    if (
      changed.some((path) =>
        /^(net|masterKey|deployment|extensionConfig\.object-store-s3)(\.|$)/.test(path),
      )
    )
      lost();
  });
  client.on("error", lost);
  client.on("end", lost);
  client.on("notification", () => events.dispatchEvent(new Event("change")));
  const ready = (async () => {
    await client.connect();
    await client.query("LISTEN capybara_storage_cleanup");
    if (closed) throw new Error("Storage subscription closed");
  })();
  void ready.catch(lost);
  return {
    events,
    ready,
    async close() {
      if (closed) return;
      closed = true;
      off();
      await client.end();
    },
  };
}
