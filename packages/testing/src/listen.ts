import type { Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";

/**
 * Listens `server` on `host` (a free port), and on the same port on every address in
 * `extraHosts` through a plain TCP listener that hands each connection to the same HTTP server:
 * one server, one state, no hop. A fake reached by an in-process kernel on loopback and by
 * isolated sandboxes on a bridge address listens on exactly those two addresses, never on all.
 */
export async function listenOn(
  server: Server,
  host: string,
  extraHosts: readonly string[] = [],
): Promise<{ port: number; closeExtras(): Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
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
        listener.listen(address.port, extra, () => {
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
