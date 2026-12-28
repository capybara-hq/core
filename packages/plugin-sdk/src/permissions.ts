export {
  DEVICE_ACCESS_MAX_SERVICES,
  ExtensionPermissionError,
  type ExtensionPermissions,
  ExtensionPointUnavailableError,
  HOOK_MOUNT_POINTS,
  type HookMountPoint,
  PEOPLE_FIELDS,
  PERMISSION_DECLARATION_KEYS,
  PERMISSION_PURPOSE_MAX_CHARS,
  type PeopleField,
  type PermissionPurpose,
} from "./permissions/types.js";
export { embedSurfaceProblems, validateUiContributions } from "./permissions/ui.js";
export { checkPermissions, validatePermissions } from "./permissions/validate.js";
