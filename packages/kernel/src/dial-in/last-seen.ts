import { sql } from "kysely";

// Traffic and pings write at most once a minute. The sweeps and local turns
// share the same grace window, measured by the database on every replica.
export const recentMachineCutoff = sql<Date>`now() - interval '3 minutes'`;
