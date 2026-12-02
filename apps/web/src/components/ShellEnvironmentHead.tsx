"use client";

import { applyShellEnvironment, readShellEnvironment } from "@capybara-hq/design";
import { ShellEnvironmentScript, SystemSchemeScript } from "@capybara-hq/design/shell-environment";
import { useLayoutEffect, useSyncExternalStore } from "react";

const subscribe = () => () => {};
const onClient = () => false;
const onServer = () => true;

/**
 * Renders the Shell environment no-flash `<script>` (mobile layout spec §9.3) and the first visit's
 * scheme script (the system scheme without a `cb-theme` choice, #1226) during SSR and
 * hydration, and omits it on non-hydrating client mounts (such as Next's `__next_error__` CSR
 * fallback for 404 and SSR error pages), where React 19 logs an error because client-rendered
 * `<script>` elements never execute. On client-only mounts inside a native shell, applies the
 * shell environment to `<html>` directly before paint.
 */
export function ShellEnvironmentHead({ nonce }: { nonce?: string }) {
  const renderScript = useSyncExternalStore(subscribe, onClient, onServer);

  useLayoutEffect(() => {
    const env = readShellEnvironment(window);
    if (env !== null) applyShellEnvironment(document.documentElement, env);
  }, []);

  if (!renderScript) return null;
  const n = nonce === undefined ? {} : { nonce };
  // and the first visit's scheme: the system's until the visitor picks one (#1226)
  return (
    <>
      <ShellEnvironmentScript {...n} />
      <SystemSchemeScript {...n} />
    </>
  );
}
