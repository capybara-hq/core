// Lexical places a layout-only break after a final newline.
function placeholder(node: Node | null): boolean {
  return (
    node instanceof Element &&
    node.matches("br[data-lexical-managed-linebreak]") &&
    !node.nextSibling
  );
}

/** A caret before a token or a hard break isn't at the end, even if no plain text follows. */
function editingEnd(root: HTMLElement): boolean {
  const doc = root.ownerDocument;
  if (doc.activeElement !== root) return false;
  const selection = doc.getSelection();
  const anchor = selection?.anchorNode;
  if (!selection?.isCollapsed || !anchor || !root.contains(anchor)) return false;
  const length =
    anchor.nodeType === Node.TEXT_NODE ? anchor.nodeValue?.length : anchor.childNodes.length;
  if (
    selection.anchorOffset !== length &&
    !placeholder(anchor.childNodes.item(selection.anchorOffset))
  )
    return false;
  for (let node: Node | null = anchor; node && node !== root; node = node.parentNode) {
    if (node.nextSibling && !placeholder(node.nextSibling)) return false;
  }
  return true;
}

/** A keyboard or window resize can rewrap a focused draft without moving its caret into view. */
export function followDraftEnd(root: HTMLElement): () => void {
  // WebKit and Chromium can leave a few pixels of line leading below the visible caret.
  const nearEnd = () => root.scrollHeight - root.scrollTop - root.clientHeight <= 4;
  let pinned = nearEnd();
  let width = root.clientWidth;
  let height = root.clientHeight;
  let frame = 0;
  let composing = false;
  let top = root.scrollTop;
  const remember = () => {
    // A delayed scroll from the last resize may arrive after new text has wrapped.
    if ((frame || composing) && root.scrollTop >= top) return;
    // A resize can deliver a scroll event before its observer. Keep the previous position then.
    if (root.clientWidth === width && root.clientHeight === height) {
      pinned = nearEnd();
      top = root.scrollTop;
    }
  };
  const update = () => {
    // Reflow can clamp the scroll offset. At a stable width a decrease means manual scrollback.
    const reflow = root.clientWidth !== width;
    if (!reflow && root.scrollTop < top && !nearEnd()) pinned = false;
    // Keep tracking dimensions during composition so scrollback after rotation still wins.
    if (!composing && pinned && editingEnd(root)) root.scrollTop = root.scrollHeight;
    top = root.scrollTop;
    width = root.clientWidth;
    height = root.clientHeight;
    if (!composing) pinned = nearEnd();
  };
  const observer = new ResizeObserver(update);
  observer.observe(root);
  // Typing can wrap another line without resizing the capped box.
  const afterInput = () => {
    if (composing || !pinned || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      update();
    });
  };
  const start = () => {
    composing = true;
  };
  const finish = () => {
    composing = false;
    afterInput();
  };
  root.addEventListener("compositionstart", start);
  root.addEventListener("compositionend", finish);
  root.addEventListener("scroll", remember);
  root.addEventListener("input", afterInput);
  return () => {
    root.removeEventListener("compositionstart", start);
    root.removeEventListener("compositionend", finish);
    observer.disconnect();
    cancelAnimationFrame(frame);
    root.removeEventListener("scroll", remember);
    root.removeEventListener("input", afterInput);
  };
}
