import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../../src/db/migrator.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

export async function migrateThrough(
  url: string,
  version:
    | "0264"
    | "0268"
    | "0269"
    | "0276"
    | "0277"
    | "0279"
    | "0280"
    | "0281"
    | "0282"
    | "0285"
    | "0286"
    | "0294"
    | "0295"
    | "0313"
    | "0314"
    | "0316"
    | "0320"
    | "0330",
) {
  const dir = await mkdtemp(join(tmpdir(), `cap-${version}-`));
  try {
    for (const file of await readdir(KERNEL_MIGRATIONS_DIR)) {
      if (file.endsWith(".sql") && file.slice(0, 4) <= version) {
        await copyFile(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
      }
    }
    await migrate(url, { schema: "capybara", dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
