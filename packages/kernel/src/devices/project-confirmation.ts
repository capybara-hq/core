export type ProjectWriteAuthority = { name: string; path: string; state: "applied" | "missing" };
export const PROJECT_CONFIRMATION_REQUIRED =
  "Confirm this exact project path on the device page before writing to it.";
