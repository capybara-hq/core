/** Maximum time to dispatch and execute an isolated invocation. */
export const ISOLATED_CALL_TIMEOUT_MS = 60_000;

/** Reuse window of a checked-in child client. The gate also enforces its own hard age. */
export const ISOLATED_PG_POOL_LIFETIME_SECONDS = 55;
