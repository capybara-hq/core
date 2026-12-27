import {
  DEFAULT_SANDBOX_ROOTS,
  machineWriteRootRefusal,
  rootsOf,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import { machineRefusal, tooBroad } from "../devices/project-rules.js";
import { aboveHome, canonicalRoot } from "../devices/working-root.js";
import { ApiError } from "../errors.js";
import { storedReport } from "./device-reports.js";
import type { DeviceProjectReach } from "./device-sandbox.js";
import { ownerRefusalOpts } from "./machine-write-roots.js";

/** The same stored device facts drive binding and its batched sidebar preview. */
export function projectRoots(
  report: unknown,
  handle: SandboxHandle | null,
  projectReach: DeviceProjectReach | undefined,
) {
  return {
    workspace: handle === null ? DEFAULT_SANDBOX_ROOTS.workspace : rootsOf(handle).workspace,
    home: projectReach === "workspace" ? null : (storedReport(report)?.home ?? null),
    ...(projectReach !== undefined && { projectReach }),
  };
}

export function projectBindingError(
  row: { name: string; path: string },
  scope: {
    workspace: string;
    home: string | null;
    owner?: boolean;
    projectReach?: DeviceProjectReach;
  },
): ApiError | null {
  // a home reported after the project was added can put it above the home: the working root
  // would fall back for it, so it is not bound (the add rule, project root §4.3)
  if (aboveHome(row.path, scope.home)) return tooBroad(row.name);
  // a device with an owner: a stored project its machine now refuses as a write root (a home
  // reported after it was added, the home itself) is refused as adding it would be
  // (`device.project_refused` with the machine's reason), never bound. A stored path the check
  // cannot read is left to the callers' own checks (a generic failure, never naming the path)
  if (scope.owner === true && scope.home !== null) {
    let refusal: string | null = null;
    try {
      refusal = machineWriteRootRefusal(
        row.path,
        scope.home,
        ownerRefusalOpts(scope.home, scope.workspace),
      );
    } catch {
      // unreadable: not this check's to refuse
    }
    if (refusal !== null) return machineRefusal(row.path, refusal);
  }
  if (scope.projectReach === "workspace") {
    const path = canonicalRoot(row.path),
      workspace = canonicalRoot(scope.workspace);
    if (path !== workspace && !path.startsWith(workspace === "/" ? "/" : `${workspace}/`))
      return new ApiError(
        "device.project_outside_mode",
        "The project's path is outside the device workspace.",
      );
  }
  return null;
}
