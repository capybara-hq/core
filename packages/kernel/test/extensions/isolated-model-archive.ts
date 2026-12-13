import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { packPluginDir } from "../helpers/plugin-packages.js";
export async function packModelFixture() {
  const src = fileURLToPath(new URL("../../../../plugins/model-fake", import.meta.url));
  // The normal deployment schema includes unions outside the isolated subset. Only the
  // temporary test archive supplies fixed models. Keep the actual script and its token rule.
  const bytes = await packPluginDir(src, async (copy) => {
    await rename(join(copy, "src/index.ts"), join(copy, "src/original.ts"));
    await writeFile(
      join(copy, "src/index.ts"),
      `
import {defineExtension,MODEL_PROVIDER_EXTENSION_POINT_V2} from "@capybara-hq/plugin-sdk";
import original from "./original.js";
import {createFakeProvider} from "./script.js";
const {config,...manifest}=original;
export default defineExtension({...manifest,setup(ctx){
  ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2,createFakeProvider({
   kv:ctx.kv,models:[{id:"fake-1"},{id:"emb-1",kind:"embedding"},{id:"img-1",kind:"image_generation"}]
  }));
}});
`,
    );
  });
  return bytes;
}
