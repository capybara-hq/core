import { cp, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * model-fake's optional cache configuration is a union outside the isolated schema subset.
 * Narrow only the declared schema in a temporary copy. Keep the original setup, validation,
 * permissions and implementation, including its real ctx.kv cache.
 */
export async function stageModelFake(dir: string) {
  const source = fileURLToPath(new URL("../../../plugins/model-fake/", import.meta.url));
  for (const entry of ["src", "package.json", ".capybara-plugin"]) {
    await cp(join(source, entry), join(dir, entry), { recursive: true });
  }
  await symlink(join(source, "node_modules"), join(dir, "node_modules"), "dir");
  const entry = join(dir, "src/index.ts");
  await rename(entry, join(dir, "src/original.ts"));
  await writeFile(
    entry,
    `
import { defineExtension } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import original from "./original.js";
const deployment = z.object({
  models: z.array(z.object({ id: z.string(), kind: z.string().optional() })),
});
export default defineExtension({ ...original, config: { deployment } });
`,
  );
}
