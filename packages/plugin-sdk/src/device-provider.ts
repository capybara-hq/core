/**
 * Device provider contract `device-provider@2` (device model simplification design, §6.4): a
 * multi, brokered, org-scoped extension point (only the kernel's `SandboxService` consumes it;
 * `requires` orders loading and grants no access). The provider implements only the primitives
 * below; the kernel builds `glob` / `grep` / `edit` from `exec` plus `readFile` / `writeFile`.
 *
 * A device separates its **file system** from its **instance**: the file system
 * (`createFileSystem`) lives until the device is deleted (`destroyFileSystem`); instances
 * (`create`) attach to it and come and go (`destroy` drops the instance and keeps the files).
 *
 * Every work call carries the {@link OperationRules} the kernel computed for it; the provider
 * enforces them inside its fixed rules and states what it can enforce in its static
 * {@link DeviceProviderDeclarations}.
 */

export * from "./device-provider/errors.js";
export * from "./device-provider/exec.js";
export * from "./device-provider/handles.js";
export * from "./device-provider/network.js";
export * from "./device-provider/paths.js";
export * from "./device-provider/provider.js";
export * from "./device-provider/report.js";
export * from "./device-provider/service.js";
export { validateAllowHost } from "./host-validation.js";
