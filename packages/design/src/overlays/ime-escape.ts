// Radix checks Escape at document capture, before the focused field sees the key.
// Safari can clear isComposing while the IME still owns keyCode 229.
export function preventDismissDuringComposition(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) event.preventDefault();
}
