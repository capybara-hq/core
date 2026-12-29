export type ExclusionCategory = "human-only" | "secret" | "transport" | "internal";

export type Exclusion = { route: string; category: ExclusionCategory; reason: string };
