import type { Filter } from "./client-query";
import { type Filter as SearchFilter } from "./client-query";
import { clientQuery } from "./client-query";
import { subQueries } from "./routes/sub";
import { serverQuery } from "./server-query";

export const queries = (_filter: Filter & SearchFilter) => [
  clientQuery(),
  serverQuery(),
  ...subQueries(),
];
