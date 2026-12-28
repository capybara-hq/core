import type { Filter } from "../client-query";
export type { Filter as SubFilter } from "../client-query";
export { type Filter as ReexportedFilter } from "../client-query";
import { clientQuery } from "../client-query";
export { clientQuery as reexportedClientQuery } from "../client-query";
import { cycleMarker } from "./cycle";

export const subQueries = (_filter?: Filter) => [clientQuery(), cycleMarker()];
