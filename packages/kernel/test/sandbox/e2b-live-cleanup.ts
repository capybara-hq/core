import { z } from "zod";
import { type E2bReply, isE2bError } from "../../src/sandbox/provider-transports/e2b-endpoint.js";

type Request = (
  method: string,
  path: string,
  body?: unknown,
  query?: Record<string, string>,
) => Promise<E2bReply>;
const validMarker = /^w2312-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sandboxID = z.string().regex(/^[a-z0-9]{1,56}$/);
const marked = z.object({
  sandboxID,
  metadata: z.object({ "capybara-sandbox-name": z.string().regex(validMarker) }),
});

export async function removeOwned(request: Request, sandbox: string, marker: string) {
  const path = "/sandboxes/" + sandboxID.parse(sandbox);
  const read = await request("GET", path);
  if (read.status === 404 && isE2bError(read)) return;
  const match = marked.safeParse(read.body);
  if (
    read.status !== 200 ||
    !match.success ||
    match.data.sandboxID !== sandbox ||
    match.data.metadata["capybara-sandbox-name"] !== marker
  )
    throw new Error("E2B live cleanup could not confirm ownership");
  const removed = await request("DELETE", path);
  if (removed.status !== 204 && !(removed.status === 404 && isE2bError(removed)))
    throw new Error("E2B live cleanup refused");
  const verify = await request("GET", path);
  if (verify.status !== 404 || !isE2bError(verify))
    throw new Error("E2B live deletion unconfirmed");
}

// A killed runner cannot execute afterAll. List first and require one complete run
// marker for deletion. Finish pagination before deleting anything.
export async function sweep(mode: string, request: Request) {
  const selected = mode.startsWith("delete:") ? mode.slice(7) : "";
  if (mode !== "list" && !validMarker.test(selected))
    throw Error("Expected list or delete:<exact marker>");
  const found = new Map<string, string>();
  const seen = new Set<string>();
  let nextToken: string | undefined;
  do {
    const reply = await request("GET", "/v2/sandboxes", undefined, {
      state: "running,paused",
      limit: "100",
      ...(nextToken && { nextToken }),
    });
    if (reply.status !== 200 || !Array.isArray(reply.body)) throw Error("E2B sweep listing failed");
    for (const item of reply.body) {
      const row = marked.safeParse(item);
      if (!row.success) continue;
      const marker = row.data.metadata["capybara-sandbox-name"];
      if (found.has(marker)) throw Error("Ambiguous E2B sweep marker");
      found.set(marker, row.data.sandboxID);
    }
    nextToken = reply.nextToken;
    if (nextToken !== undefined) {
      if (!nextToken || seen.has(nextToken) || seen.size >= 999)
        throw Error("Incomplete E2B sweep listing");
      seen.add(nextToken);
    }
  } while (nextToken);
  if (!selected) return [...found.keys()];
  const target = found.get(selected);
  if (!target) return [];
  await removeOwned(request, target, selected);
  return [selected];
}
