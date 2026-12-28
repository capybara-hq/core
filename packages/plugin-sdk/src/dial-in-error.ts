/** A machine frame that is not a valid dial-in envelope. The kernel closes the socket on it. */
export class DialInProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DialInProtocolError";
  }
}
