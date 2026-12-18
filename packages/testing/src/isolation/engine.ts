import { request } from "node:http";

/** The Engine API version the guard and HAProxy policy speak (`/v1.44/...`). */
export const ENGINE_API = "/v1.44";

/** A request to the Engine API over its Unix socket; the body is read whole. */
export function engineRequest(
  socket: string,
  opts: {
    method?: "GET" | "POST" | "DELETE";
    path: string;
    /** A JSON request body. */
    body?: unknown;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = request(
      {
        socketPath: socket,
        path: `${ENGINE_API}${opts.path}`,
        method: opts.method ?? "GET",
        ...(body !== undefined && {
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        }),
        timeout: opts.timeoutMs ?? 5_000,
        ...(opts.signal !== undefined && { signal: opts.signal }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("The Engine did not answer in time")));
    req.on("error", reject);
    req.end(body);
  });
}

/** GET a path of the Engine API over its Unix socket. */
export function engineGet(
  socket: string,
  path: string,
  timeoutMs = 5_000,
): Promise<{ status: number; body: string }> {
  return engineRequest(socket, { path, timeoutMs });
}

const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;

/** The runtime image as both daemons need it: its local ID and a reference that names it. */
export interface ResolvedRuntimeImage {
  /** Local immutable image ID on the dedicated Engine (`extensionHost.isolation.image`). */
  id: string;
  /** A reference (`repository:tag` or `repository@digest`) the guard container starts from. */
  ref: string;
}

/**
 * The first error line of an Engine pull's progress stream (`{"error": "..."}`), or undefined.
 * The Engine answers 200 and reports a failed pull only inside the stream.
 */
export function pullStreamError(body: string): string | undefined {
  for (const line of body.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const entry = JSON.parse(line) as { error?: unknown };
      if (typeof entry.error === "string") return entry.error;
    } catch {
      // a partial line: the stream is informational except for its error entries
    }
  }
  return undefined;
}

/**
 * The reference the guard container starts from for an inspected image: `image` itself unless it
 * is a bare image ID, then the image's first tag or digest on the dedicated Engine (the default
 * daemon must hold the same reference).
 */
export function guardReference(
  image: string,
  inspected: { RepoTags?: string[] | null; RepoDigests?: string[] | null },
): string | undefined {
  if (!IMAGE_ID.test(image)) return image;
  return inspected.RepoTags?.[0] ?? inspected.RepoDigests?.[0];
}

/**
 * Resolves the runtime image on the dedicated Engine. A reference that is not there yet is pulled
 * through that Engine's socket (the sandboxes start from it there). A bare image ID must already
 * be loaded and carry a tag or digest, which the guard container then starts from on the default
 * daemon.
 */
export async function resolveRuntimeImage(
  socket: string,
  image: string,
  signal?: AbortSignal,
): Promise<ResolvedRuntimeImage> {
  const inspect = () =>
    engineRequest(socket, { path: `/images/${image}/json`, ...(signal && { signal }) });
  let found = await inspect();
  if (found.status === 404 && !IMAGE_ID.test(image)) {
    const pulled = await engineRequest(socket, {
      method: "POST",
      path: `/images/create?${new URLSearchParams({ fromImage: image })}`,
      timeoutMs: 600_000,
      ...(signal && { signal }),
    });
    const error = pulled.status === 200 ? pullStreamError(pulled.body) : pulled.body.trim();
    if (error !== undefined) {
      throw new Error(`The dedicated Engine could not pull ${image}: ${error}`);
    }
    found = await inspect();
  }
  if (found.status !== 200) {
    throw new Error(
      `The runtime image ${image} is not on the dedicated Engine (HTTP ${found.status}): ` +
        `load it there, e.g. docker save ${image} | docker -H unix://${socket} load`,
    );
  }
  const inspected = JSON.parse(found.body) as {
    Id?: string;
    RepoTags?: string[] | null;
    RepoDigests?: string[] | null;
  };
  if (!inspected.Id || !IMAGE_ID.test(inspected.Id)) {
    throw new Error(`The dedicated Engine reported no image ID for ${image}`);
  }
  const ref = guardReference(image, inspected);
  if (ref === undefined) {
    throw new Error(
      `The runtime image ${image} has no tag or digest to start the Engine guard from: pass a reference`,
    );
  }
  return { id: inspected.Id, ref };
}
