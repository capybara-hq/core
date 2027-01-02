import {
  type Finding,
  memberName,
  type Node,
  type ParsedFile,
  stringValue,
  walk,
} from "../source.js";

// These handlers receive keys through a guard in another component or callback.
// Scope each exception to a handler so another listener in the same file still fails.
const delegates: Record<string, string> = {
  "controls/number-draft.ts:useNumberDraft":
    "The hook returns activationKeys together with the input handlers.",
  "controls/principal-picker.tsx:onKeyDown":
    "Panel renders the search inside the guarded Popover or BottomSheet.",
  "conversation/composer/parts.tsx:handleComposerKeyDown":
    "ComposerEditor captures keys before Lexical dispatches commands.",
  "conversation/menu.tsx:onFilterKey":
    "AnchoredContent calls overlayKeys before forwarding to the filter.",
  "display/board/wide-board.tsx:handleHeldKey":
    "SortableCard guards its keydown before dispatching to the held-card handler.",
  "display/board/wide-board.tsx:handleIdleKey":
    "SortableCard guards its keydown before dispatching to the idle-card handler.",
  "native.ts:useNativeMenuTrigger":
    "Menu and ConvMenu guard their triggers before the native menu shortcut.",
  "table/DataTable.tsx:onRowKey": "DataTableRow guards the row before forwarding its event.",
  "components/AgentForm.tsx:onKeyDown":
    "The form only submits single-line Input fields, guarded at their target.",
  "components/MarketplaceSourceDialog.tsx:onKeyDown":
    "The containing Dialog captures activation before form submission.",
};

function activationKey(n: Node) {
  return n.type === "MemberExpression" && ["key", "code"].includes(memberName(n) ?? "");
}

function comparison(n: Node, parent: Node | null) {
  if (n.type === "SwitchCase" && parent && activationKey(parent.discriminant as Node))
    return stringValue(n.test);
  if (n.type !== "BinaryExpression") return;
  if (activationKey(n.left as Node)) return stringValue(n.right);
  if (activationKey(n.right as Node)) return stringValue(n.left);
}

function guardedElement(n: Node) {
  if ((n.name as Node).name === "Input") return true;
  return (n.attributes as Node[]).some((a) => {
    if (a.type === "JSXSpreadAttribute")
      return ["activationKeys", "overlayKeys"].includes(String((a.argument as Node).name));
    if ((a.name as Node).name !== "onKeyDownCapture") return false;
    const handler = (a.value as Node | null)?.expression as Node | undefined;
    return ["guardRowActivation", "guardItemActivation", "guardActivation"].includes(
      String(handler?.name),
    );
  });
}

export function activationKeyFindings(p: ParsedFile): Finding[] {
  if (!/["'`](Enter|Escape)["'`]/.test(p.source)) return [];
  const file = p.file.replaceAll("\\", "/").split("/src/").at(-1);
  if (file === "controls/activation.ts") return [];
  const parents = new Map<Node, Node>();
  const guarded = new Set<Node>();
  const handlers = new Set<string>();
  const checks: Node[] = [];
  walk(p.program, (n, parent) => {
    if (parent) parents.set(n, parent);
    const key = comparison(n, parent);
    if (key === "Enter" || key === "Escape") checks.push(n);
    if (n.type === "JSXOpeningElement" && guardedElement(n)) {
      guarded.add(n);
      for (const a of n.attributes as Node[]) {
        if ((a.name as Node | undefined)?.name !== "onKeyDown") continue;
        const fn = (a.value as Node | null)?.expression as Node | undefined;
        const body = fn?.body as Node | undefined;
        if (fn?.type === "Identifier") handlers.add(String(fn.name));
        if (fn?.type === "ArrowFunctionExpression" && body?.type === "CallExpression") {
          const callee = body.callee as Node;
          if (callee.type === "Identifier") handlers.add(String(callee.name));
        }
      }
    }
    if (
      n.type === "CallExpression" &&
      ["guardActivation", "isCompositionKey"].includes(String((n.callee as Node).name))
    ) {
      const fn = enclosingFunction(n, parents);
      if (fn) guarded.add(fn);
    }
  });
  return checks
    .filter((n) => {
      for (let owner = parents.get(n); owner; owner = parents.get(owner)) {
        if (guarded.has(owner)) return false;
        const name = (owner.id as Node | undefined)?.name;
        if (typeof name === "string" && (handlers.has(name) || delegates[`${file}:${name}`]))
          return false;
      }
      return true;
    })
    .map((n) => ({
      file: p.file,
      line: p.lineOf(n.start),
      rule: "design-activation-keys",
      message: "Guard Enter and Escape with controls/activation before handling the key.",
    }));
}

function enclosingFunction(n: Node, parents: Map<Node, Node>) {
  for (let owner = parents.get(n); owner; owner = parents.get(owner)) {
    if (
      ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(owner.type)
    )
      return owner;
  }
}
