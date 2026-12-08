import { ApiError } from "../errors.js";

/** The text an administrator or the model reads when a disabled connector is used. */
export const CONNECTOR_DISABLED_TEXT =
  "The connector is disabled; ask an administrator to enable it";

/**
 * The connector was disabled while a credential was being read (a race with an admin's switch).
 * Still `validation_failed` (HTTP 400) on an HTTP route; a tool call reports it as a tool error.
 */
export class ConnectorDisabled extends ApiError {
  constructor() {
    super("validation_failed", CONNECTOR_DISABLED_TEXT, [
      { path: "status", message: CONNECTOR_DISABLED_TEXT },
    ]);
    this.name = "ConnectorDisabled";
  }
}
