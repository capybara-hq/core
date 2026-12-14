import NextLink from "next/link";
import {
  redirect as nextRedirect,
  usePathname as nextUsePathname,
  useRouter as nextUseRouter,
  useSearchParams as nextUseSearchParams,
} from "next/navigation";
import { type ComponentProps, createElement } from "react";

/**
 * Each automatic route prefetch renders metadata and spends the viewer's API quota on
 * theme and session reads. WarmLink still warms the selected route on pointerdown.
 */
export function Link(props: ComponentProps<typeof NextLink>) {
  return createElement(NextLink, { ...props, prefetch: false });
}

export const usePathname = nextUsePathname;
export const useRouter = nextUseRouter;
export const useSearchParams = nextUseSearchParams;
export const redirect = nextRedirect;
