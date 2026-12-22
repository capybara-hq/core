import type { Selectable } from "kysely";
import type { E2bTemplateBuildTable } from "../../db/kernel-schema.js";

export type E2bBuildFailure =
  | "alias_taken"
  | "alias_mismatch"
  | "concurrent_build"
  | "build_failed"
  | "timeout"
  | "config_changed"
  | "endpoint_refused"
  | "provider_error";
export type E2bBuildPhase = "requested" | "submitted" | "building" | "ready" | "applied" | "failed";
export type BuildStep =
  | "alias"
  | "inventory"
  | "create"
  | "retry"
  | "recover"
  | "exact"
  | "verify"
  | "start"
  | "poll"
  | "final"
  | "apply"
  | "done";
export type E2bTemplateBuild = Selectable<E2bTemplateBuildTable>;
