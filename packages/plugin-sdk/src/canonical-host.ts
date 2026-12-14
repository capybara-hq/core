/** Fold ASCII host case for private host comparison. Preserve brackets, address spelling and explicit ports. */
export function canonicalHost(host: string): string {
  return host.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}
