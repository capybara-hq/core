import { DeviceRequestNotSentError, type OperationRules } from "@capybara-hq/plugin-sdk";

/** What a refused call answers once its device's network is published again: model-visible. */
export const NETWORK_RESTORING_TEXT =
  "Nothing ran: the device's network was being restored when this call started. Run the call again.";
/**
 * What a refused call that consumed its operation identity answers and records, the same text
 * whether its republication then succeeded or failed (the record is written first, and what the
 * model sees equals what the log and a replay give): model-visible.
 */
export const NETWORK_CONSUMED_TEXT =
  "Nothing ran: the device's network was being restored when this call started. Run the call again; if it fails the same way, the device has no network access for now.";
/** What a refused read answers when its republication failed (fail closed): model-visible. */
export const NETWORK_NOT_RESTORED_TEXT =
  "Nothing ran: the device's network could not be restored, so it has no network access for now. Run the call again later.";
const MESSAGE = NETWORK_RESTORING_TEXT;

/**
 * A rules-bearing call on a shared lease found the device's published network different from its
 * rules, or behind its network fence (#2312 C4b): only the device's exclusive holder republishes,
 * so the transport refuses before anything but inspects was sent. Nothing ran (a not-sent scope
 * refusal). The kernel answers it once: one upgrade to the exclusive lease and one publication;
 * then a read retries once (a second refusal surfaces with this message), and a call that
 * consumed its operation identity records and answers {@link NETWORK_CONSUMED_TEXT}.
 *
 * Constructed only host-side by a kernel transport: a value from a child never becomes one.
 */
export class NetworkRepublishRequiredError extends DeviceRequestNotSentError {
  readonly networkRepublishRequired = true as const;

  constructor(
    readonly publicNetwork: OperationRules["publicNetwork"],
    readonly networkFence: string,
  ) {
    super(MESSAGE);
  }
}

/**
 * A not-sent answer of the network republication, with one of the texts above: the answer a
 * consumed call recorded (live and replayed alike), or a read's failed republication.
 * Kernel-made only: a child's value never becomes one.
 */
export class NetworkNotSentError extends DeviceRequestNotSentError {
  readonly networkNotSent = true as const;
}

/**
 * A refused call whose one republication failed: nothing ran, and the device has no egress path
 * until its network is published again (fail closed). Actionable for the model.
 */
export function networkNotRestored(): NetworkNotSentError {
  return new NetworkNotSentError(NETWORK_NOT_RESTORED_TEXT);
}

/** The consumed refused call's answer, recorded and returned alike. */
export function networkConsumed(): NetworkNotSentError {
  return new NetworkNotSentError(NETWORK_CONSUMED_TEXT);
}

/** The recorded not-sent failure of a consumed refused call, rebuilt with its text (a replay). */
export function replayedNetworkNotSent(message: string): NetworkNotSentError | undefined {
  return message === NETWORK_CONSUMED_TEXT ? new NetworkNotSentError(message) : undefined;
}

/** The model-visible text of a network republication's not-sent answer, or undefined. */
export function networkNotSentText(e: unknown): string | undefined {
  return e instanceof NetworkRepublishRequiredError || e instanceof NetworkNotSentError
    ? e.message
    : undefined;
}

export function isNetworkRepublishRequired(e: unknown): e is NetworkRepublishRequiredError {
  return e instanceof NetworkRepublishRequiredError;
}
