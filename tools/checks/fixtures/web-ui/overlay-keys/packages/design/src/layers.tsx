import * as Dialog from "@radix-ui/react-dialog";
import { Content as Panel } from "@radix-ui/react-popover";
import { overlayKeys } from "./controls/activation";

export const layers = (
  <>
    <Dialog.Content />
    <Panel />
    <Panel {...overlayKeys} />
    <Dialog.Title />
  </>
);
