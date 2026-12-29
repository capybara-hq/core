/** Keyboard and pointer activation both dispatch a trusted click on the setup button. */
export function trustedButtonClick(event: MouseEvent): boolean {
  return event.isTrusted && event.target instanceof Element && !!event.target.closest("button");
}
