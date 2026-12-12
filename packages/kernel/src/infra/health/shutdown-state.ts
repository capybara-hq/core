/** Whether the process is shutting down; readiness answers 503 from then on. */
export interface ShutdownState {
  isStartupPending?(): boolean;
  isShuttingDown(): boolean;
}

/** Injection token of the {@link ShutdownState}: `GracefulShutdown` (`GracefulShutdownModule`). */
export const SHUTDOWN_STATE = Symbol("SHUTDOWN_STATE");
