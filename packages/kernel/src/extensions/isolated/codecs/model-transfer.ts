import { MAX_RPC_LEASE_MS } from "../rpc.js";

/** Both peers register these dedicated transfers. Generic invoke and broker calls stay unary. */
export const MODEL_TRANSFERS: ReadonlyMap<string, number> = new Map([
  ["model.stream", MAX_RPC_LEASE_MS],
  ["model.listModels", 300_000],
  ["model.embed", 600_000],
  ["model.generateImage", 600_000],
]);

/** The reviewed archive digest a model provider revision's lanes and binding are keyed by. */
export const REVIEWED_SHA512 = /^[0-9a-f]{128}$/;
