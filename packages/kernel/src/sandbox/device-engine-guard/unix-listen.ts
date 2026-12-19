import { once } from "node:events";
import { chmod, lstat, unlink } from "node:fs/promises";
import type { Server } from "node:net";

/**
 * Listens on a Unix socket path with mode 0660 (owner and group: the one peer that shares the
 * socket's volume and group). A socket left at the path by an earlier run is removed first;
 * anything else at the path (a file, a directory, a symlink) refuses to start.
 */
export async function listenUnix(server: Server, path: string): Promise<void> {
  const found = await lstat(path).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  });
  if (found) {
    if (!found.isSocket()) throw new Error("The listen path exists and is not a socket");
    await unlink(path);
  }
  server.listen(path);
  await Promise.race([
    once(server, "listening"),
    once(server, "error").then(([error]) => {
      throw error;
    }),
  ]);
  await chmod(path, 0o660);
}

/** Stops the server and destroys every connection it still holds. */
export function closeServer(server: Server, live: Iterable<{ destroy(): void }>): Promise<void> {
  return new Promise<void>((resolve) => {
    for (const socket of live) socket.destroy();
    if (!server.listening) resolve();
    else server.close(() => resolve());
  });
}
