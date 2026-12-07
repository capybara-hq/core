export function writeTab(url: string): void {
  window.history.replaceState(window.history.state, "", url);
}

export function openItem(url: string): void {
  history.pushState(null, "", url);
}

export function readState(): unknown {
  return window.history.state;
}
