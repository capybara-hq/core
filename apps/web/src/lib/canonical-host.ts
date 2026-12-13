/** Fold ASCII host case before signing. Preserve brackets, address spelling and explicit ports. */
export function canonicalHost(host: string): string {
  return host.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}
