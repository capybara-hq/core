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
import {createHash} from "node:crypto";
import original from "./original.js";
import {createFakeProvider} from "./script.js";
const {config,...manifest}=original;
export default defineExtension({...manifest,setup(ctx){
  const provider=createFakeProvider({
   kv:ctx.kv,models:[{id:"fake-1",vision:true,documents:true,cache:"none"},{id:"emb-1",kind:"embedding"},{id:"img-1",kind:"image_generation"}]
  });
  ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2,{...provider,
  async *stream(request,call){
    if(request.params?.phase==="callbacks"){
      await ctx.kv.get("probe-1");
      await ctx.kv.get("probe-2");
    }
    process.send?.({digest:createHash("sha256").update(JSON.stringify(request)).digest("hex")});
    yield* provider.stream(request,call);
  },
  async listModels(call){
    const models=await provider.listModels(call);
    if(call?.orgId && !["a","b"].includes(call.orgId))return models;
    return models.map(m=>({...m,displayName:m.id+"-"+(call?.orgId??"platform")}));
  }});
}});
`,
    );
  });
  return bytes;
}
