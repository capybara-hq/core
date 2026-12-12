import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, kernelDb } from "@capybara-hq/kernel";
import { afterAll, describe, expect, it } from "vitest";
import { fakeExtensionDir } from "../src/fixtures.js";
import {
  executionTierOf,
  ISOLATION_STORAGE_PLUGIN,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
  uploadLibraryFile,
} from "../src/isolation/index.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import { createLocalAccount, createOrg, enableOrgExtension, login } from "../src/kernel-helpers.js";

// The isolation harness's `storage` option (#1519): an isolated test kernel gets a real object
// store (the fake-object-store fixture on SeaweedFS, in the kernel process with the full access
// its review asks for) next to the isolated plugin under test, so a test can upload a library file
// and the kernel's file routes read its bytes back. Isolation profile only, like
// isolation.container.test.ts.

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const skip = docker ?? (probe.ok ? null : probe.reason);
const required = process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";
const PLUGIN = "isolation-file-preview";

describe.runIf(required && skip !== null)("the isolation profile is required", () => {
  it("is configured", () => {
    throw new Error(`CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1 but: ${skip}`);
  });
});

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.skipIf(skip !== null)(
  `the isolation harness's storage option${skip ? ` (skipped: ${skip})` : ""}`,
  () => {
    it("uploads a library file whose bytes the kernel and the isolated previewer read back", async () => {
      if (!probe.ok) throw new Error(probe.reason);
      const work = await mkdtemp(join(tmpdir(), "isolation-storage-"));
      dirs.push(work);
      const stack = await startIsolationStack({
        engineSocket: probe.profile.engineSocket,
        stateDir: probe.profile.stateDirectory,
        image: probe.profile.image,
      });
      try {
        const archive = await packPluginArchive(fakeExtensionDir(PLUGIN), work);
        const kernel = await startIsolatedTestKernel({
          stack,
          extensions: [archive.file],
          storage: true,
          config: { roles: ["api", "worker"] },
        });
        try {
          // the plugin under test stays isolated; the store runs in the kernel process
          expect(kernel.plugins).toEqual([PLUGIN]);
          expect(executionTierOf(kernel, PLUGIN)).toBe("isolated");
          expect(executionTierOf(kernel, ISOLATION_STORAGE_PLUGIN)).toBe("in_process");
          const raw = createDb(kernel.db.adminUrl, 1);
          try {
            await createLocalAccount(kernelDb(raw), "storage-owner");
          } finally {
            await raw.destroy();
          }
          const req = await login(kernel, "storage-owner");
          const orgId = await createOrg(req, "Storage");
          await enableOrgExtension(req, orgId, PLUGIN);
          const fileId = await uploadLibraryFile(req, orgId, {
            name: "hello.txt",
            contentType: "text/plain",
            bytes: new TextEncoder().encode("hello storage"),
          });
          const content = await req({
            method: "GET",
            url: `/api/v1/orgs/${orgId}/files/${fileId}/content`,
          });
          expect(content.statusCode, content.body).toBe(200);
          expect(content.body).toBe("hello storage");
          // the isolated previewer reads the stored bytes through its grant
          const preview = await req({
            method: "GET",
            url: `/api/v1/orgs/${orgId}/files/${fileId}/previews/${PLUGIN}/text`,
          });
          expect(preview.statusCode, preview.body).toBe(200);
          expect((preview.json() as { view: unknown }).view).toMatchObject({
            blocks: [
              { type: "text", markdown: expect.stringMatching(/^hello storage from process \d+$/) },
            ],
          });
        } finally {
          await kernel.close();
        }
      } finally {
        await stack.stop();
      }
    });
  },
);
