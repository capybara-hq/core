export function replaceAddress(url: string): void {
  window.history.replaceState(null, "", url);
}
