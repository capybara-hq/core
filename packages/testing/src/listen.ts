import type { Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";

/**
 * Listens on `host` and `extraHosts` on one port. Secondary TCP listeners hand connections
 * directly to the same HTTP server. A fake shared by an in-process kernel on loopback and
 * isolated sandboxes on a bridge listens only on the requested addresses.
 */
export async function listenOn(
  server: Server,
  host: string,
  extraHosts: readonly string[] = [],
): Promise<{ port: number; closeExtras(): Promise<void> }> {
  // A port free on the bridge may already belong to a loopback-only server. Allocate on
  // loopback when requested and keep that socket bound while adding the other addresses.
  const primary = extraHosts.includes("127.0.0.1") ? "127.0.0.1" : host;
  await new Promise<void>((resolve) => server.listen(0, primary, resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("not a TCP listener");
  const extras: NetServer[] = [];
  const closeExtras = () =>
    Promise.all(extras.map((extra) => new Promise<void>((done) => extra.close(() => done())))).then(
      () => {},
    );
  try {
    for (const extra of extraHosts) {
      const listener = createNetServer((socket) => server.emit("connection", socket));
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(address.port, extra === primary ? host : extra, () => {
          listener.off("error", reject);
          resolve();
        });
      });
      extras.push(listener);
    }
  } catch (error) {
    await closeExtras();
    await new Promise<void>((done) => server.close(() => done()));
    throw error;
  }
  return { port: address.port, closeExtras };
}
