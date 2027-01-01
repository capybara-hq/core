/** Read a plain preference even when the browser restricts cookie access. */
export function clientCookie(name: string): string | undefined {
  try {
    return document.cookie
      .split(/;\s*/)
      .find((c) => c.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  } catch {
    return undefined;
  }
}
