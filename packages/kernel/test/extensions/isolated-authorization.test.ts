import { expect, it, vi } from "vitest";
import { IsolatedInvocationGrants } from "../../src/extensions/isolated/authorization.js";

it("issues one grant for the callback and revokes only the affected org or plugin", async () => {
  const grants = new IsolatedInvocationGrants();
  const check = vi.fn(async () => true);
  const a = await grants.issue({ plugin: "first", orgId: "org-a" }, check);
  const b = await grants.issue({ plugin: "first", orgId: "org-b" }, check);
  const other = await grants.issue({ plugin: "second", orgId: "org-a" }, check);

  grants.revoke({ plugin: "first", orgId: "org-a" });
  expect(a?.signal.aborted).toBe(true);
  expect(b?.signal.aborted).toBe(false);
  expect(other?.signal.aborted).toBe(false);
  grants.revoke({ plugin: "first" });
  expect(b?.signal.aborted).toBe(true);
  expect(other?.signal.aborted).toBe(false);
  expect(check).toHaveBeenCalledTimes(3);
  other?.release();
  expect(other?.signal.aborted).toBe(true);
});

it("refuses admission when revocation arrives during the database check", async () => {
  const grants = new IsolatedInvocationGrants();
  let resolve!: (value: boolean) => void;
  const pending = new Promise<boolean>((done) => {
    resolve = done;
  });
  const issue = grants.issue({ plugin: "first", orgId: "org-a" }, () => pending);
  grants.revoke({ orgId: "org-a" });
  resolve(true);
  await expect(issue).resolves.toBeUndefined();
});

it("revalidates live grants on reconcile when the notification was missed", async () => {
  const grants = new IsolatedInvocationGrants();
  const check = vi.fn(async () => true);
  const grant = await grants.issue({ plugin: "first" }, check);
  check.mockRejectedValue(new Error("Authority unavailable"));
  await grants.revalidate();
  expect(grant?.signal.aborted).toBe(true);
  await grants.revalidate();
  expect(check).toHaveBeenCalledTimes(2);
});
