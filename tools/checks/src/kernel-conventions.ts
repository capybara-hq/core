/**
 * Kernel conventions residue check (nest kernel spec §2.2 and §2.4): the kernel does every concern
 * one way, and each removed pattern has a rule so it cannot come back.
 *
 * Thin facade re-exporting all rules, exception tables, constants, and `checkKernelConventions`
 * from `./kernel-conventions/*`.
 */
export {
  FACADE_ROOTS,
  KC_ALLOWED_FACTORY_TOKENS,
  KC_EXCEPTIONS,
  KC_FORWARD_REF_ALLOWLIST,
  KERNEL_SRC,
  LEGACY_NAMES,
  WIRING_ROOTS,
} from "./kernel-conventions/config.js";
export { checkKernelConventions } from "./kernel-conventions/run.js";
export {
  KC_RULES,
  type KcException,
  type KcFactoryAllowance,
  type KcOptions,
  type KcRule,
} from "./kernel-conventions/types.js";
