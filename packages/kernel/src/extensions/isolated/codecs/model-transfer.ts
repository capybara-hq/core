import { MAX_RPC_LEASE_MS } from "../rpc.js";

/** Both peers register these dedicated transfers. Generic invoke and broker calls stay unary. */
export const MODEL_TRANSFERS: ReadonlyMap<string, number> = new Map([
  ["model.stream", MAX_RPC_LEASE_MS],
  ["model.listModels", 300_000],
  ["model.embed", 600_000],
  ["model.generateImage", 600_000],
]);
