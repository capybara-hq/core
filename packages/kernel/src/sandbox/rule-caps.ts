import {
  OPERATION_RULES_MAX_PRIVATE_HOSTS,
  OPERATION_RULES_MAX_WRITE_ROOTS,
} from "@capybara-hq/plugin-sdk";

/**
 * The refusals of a device with an owner whose operation rules are full (device model
 * simplification design, §5.2): one operation carries at most
 * {@link OPERATION_RULES_MAX_WRITE_ROOTS} write roots and {@link OPERATION_RULES_MAX_PRIVATE_HOSTS}
 * private hosts. Another approval past a cap would be cut from the rules, so the command would be
 * stopped and asked about again without end: it is refused with what to do instead.
 */
export const WRITE_ROOTS_FULL_TEXT = `This conversation already has the most directories a command on this device can write (${OPERATION_RULES_MAX_WRITE_ROOTS}, with the working directory and the device workspace), so no other directory can be approved and this call did not run. Work inside a directory already approved (approvals expire 24 hours after they were given), or continue in a new conversation.`;

export const PRIVATE_HOSTS_FULL_TEXT = `This device already remembers the most private addresses a command can carry (${OPERATION_RULES_MAX_PRIVATE_HOSTS}), so no other private address can be allowed and this call did not run. Ask the user to revoke some on the device page, then run the command again.`;

/** Whether `writeRoots` and `privateHosts` fit in one operation's rules. */
export function ruleCapRefusal(rules: {
  writeRoots: readonly string[];
  privateHosts: readonly string[];
}): string | null {
  if (new Set(rules.writeRoots).size > OPERATION_RULES_MAX_WRITE_ROOTS)
    return WRITE_ROOTS_FULL_TEXT;
  if (new Set(rules.privateHosts).size > OPERATION_RULES_MAX_PRIVATE_HOSTS)
    return PRIVATE_HOSTS_FULL_TEXT;
  return null;
}
