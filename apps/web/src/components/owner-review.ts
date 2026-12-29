"use client";
import { popOverlaysThen } from "@capybara-hq/design";
import { hashKey, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useRef } from "react";
import { useRouter } from "../i18n/navigation";
import { deviceHasOwner } from "../lib/devices";
import { pageParamsOf, searchOf } from "../lib/page-params";
import { deviceQuery } from "../lib/query/devices";
import { hostDecisionsQuery, type Machine, machineQuery } from "../lib/query/owner";
import { meQuery } from "../lib/query/shell";
import type { Me } from "../lib/session";
import type { HostReview, UiContributionItem } from "../lib/ui";

type Handoff = {
  review: HostReview;
  orgId: string;
  accountId: string;
  destination: string;
  source: string;
  deadline: number;
};

// One navigation in the current tab. The address carries only an opaque marker, never
// approval data or a caller-provided redirect. Reloading or sharing it has no effect.
const pending = new WeakMap<QueryClient, Handoff & { clear(): void }>();

// A full-page navigation unmounts setup before the device can render its owner
// sections. Guard this gap independently of either component's lifetime.
function stage(qc: QueryClient, h: Handoff) {
  pending.get(qc)?.clear();
  const clear = () => {
    if (pending.get(qc)?.clear === clear) pending.delete(qc);
    window.clearTimeout(timer);
    window.removeEventListener("popstate", clear);
    window.removeEventListener("pagehide", clear);
  };
  const timer = window.setTimeout(clear, Math.max(0, h.deadline - Date.now()));
  pending.set(qc, { ...h, clear });
  window.addEventListener("popstate", clear);
  window.addEventListener("pagehide", clear);
}

const address = () => window.location.pathname + window.location.search;
function account(qc: QueryClient, orgId: string) {
  const session = qc.getQueryState<Me>(meQuery().queryKey);
  const me = session?.data;
  if (session?.status === "success" && me?.via === "session" && me.currentOrgId === orgId)
    return me.account.id;
  return;
}

export function useSetupReview(c: UiContributionItem, orgId: string | null) {
  const qc = useQueryClient();
  const router = useRouter();
  const path =
    c.slot === "org.page" && c.frame === "page" && c.kind === "component" && orgId
      ? `/p/${encodeURIComponent(c.plugin)}/${encodeURIComponent(c.id)}`
      : undefined;
  const click = useRef<MouseEvent | null>(null);
  const sequence = useRef(0);
  useLayoutEffect(() => {
    if (!path) return;
    const clear = () => {
      click.current = null;
      sequence.current++;
    };
    window.addEventListener("popstate", clear);
    window.addEventListener("pagehide", clear);
    return () => {
      clear();
      window.removeEventListener("popstate", clear);
      window.removeEventListener("pagehide", clear);
    };
  }, [path]);
  const handoff = useCallback(
    (action: string, payload: unknown) => {
      const gesture = click.current;
      if (
        !orgId ||
        !path ||
        action !== "setup" ||
        !gesture ||
        gesture.eventPhase === Event.NONE ||
        window.location.pathname !== path
      )
        return;
      click.current = null;
      const params = pageParamsOf(new URLSearchParams(window.location.search));
      const deviceId = params.deviceId;
      if (
        params.view !== "setup" ||
        !deviceId ||
        !/^[a-zA-Z0-9_-]+$/.test(deviceId) ||
        !payload ||
        typeof payload !== "object" ||
        !("deviceId" in payload) ||
        payload.deviceId !== deviceId
      )
        return;
      const accountId = account(qc, orgId);
      if (!accountId) return;
      const from = address();
      const deadline = Date.now() + 30000;
      const n = ++sequence.current;
      return (review: HostReview) => {
        if (
          Date.now() >= deadline ||
          n !== sequence.current ||
          from !== address() ||
          account(qc, orgId) !== accountId ||
          review.deviceId !== deviceId
        )
          return false;
        const marker = crypto.getRandomValues(new Uint32Array(4)).join("-");
        const destination = `/devices/${encodeURIComponent(deviceId)}?review=${marker}`;
        stage(qc, {
          review,
          orgId,
          accountId,
          destination,
          source: path + searchOf(params),
          deadline,
        });
        router.replace(destination);
        return true;
      };
    },
    [orgId, path, qc, router],
  );
  return { handoff, click };
}

function active(qc: QueryClient, h: Handoff) {
  return address() === h.destination && h.accountId === account(qc, h.orgId);
}

function take(qc: QueryClient, orgId: string, id: string) {
  const h = pending.get(qc);
  if (!h) return;
  h.clear();
  if (h.orgId === orgId && h.review.deviceId === id && active(qc, h) && Date.now() < h.deadline)
    return h;
  return;
}

async function refresh(qc: QueryClient, h: Handoff) {
  const {
    orgId,
    review: { deviceId: id },
  } = h;
  const device = deviceQuery(orgId, id);
  const machine = machineQuery(orgId, id);
  await Promise.all(
    [device, machine].map((q) => qc.cancelQueries({ queryKey: q.queryKey, exact: true })),
  );
  const [{ device: d }, m] = await Promise.all([
    qc.fetchQuery({ ...device, staleTime: 0, retry: false }),
    qc.fetchQuery({ ...machine, staleTime: 0, retry: false }),
  ]);
  const hosts = hostDecisionsQuery(orgId, id, m);
  if (
    !active(qc, h) ||
    !deviceHasOwner(d) ||
    d.id !== id ||
    !d.provider?.declarations?.hostServices ||
    d.machine?.id !== m.machineId ||
    !hosts.enabled
  )
    return;
  await qc.cancelQueries({ queryKey: hosts.queryKey, exact: true });
  const { pending: rows } = await qc.fetchQuery({ ...hosts, staleTime: 0, retry: false });
  const valid = () => {
    const state = qc.getQueryState<Machine>(machine.queryKey);
    const owner = qc.getQueryState<{ device: typeof d }>(device.queryKey);
    return (
      active(qc, h) &&
      owner?.status === "success" &&
      owner.data?.device.machine?.id === m.machineId &&
      owner.data.device.id === id &&
      owner.data.device.name === d.name &&
      owner.data.device.available &&
      deviceHasOwner(owner.data.device) &&
      owner.data.device.provider?.declarations?.hostServices === true &&
      state?.status === "success" &&
      hashKey(hostDecisionsQuery(orgId, id, state.data).queryKey) === hashKey(hosts.queryKey)
    );
  };
  const intent = rows.find(
    (p) =>
      p.intentId === h.review.intentId &&
      p.digest === h.review.digest &&
      p.service === h.review.service,
  );
  if (intent && valid()) return { intent, valid };
  return;
}

type Offer = NonNullable<Awaited<ReturnType<typeof refresh>>> & {
  returnToSetup: () => void;
};
export function useIncomingReview(orgId: string, id: string, offer: (value: Offer) => void) {
  const qc = useQueryClient();
  const router = useRouter();
  const latest = useRef({ offer, router });
  latest.current = { offer, router };
  useLayoutEffect(() => {
    let live = true;
    const leave = () => {
      live = false;
    };
    const initial = address();
    const onPop = () => {
      if (address() !== initial) leave();
    };
    // Consume after the mount commits, including React's development remount.
    void Promise.resolve().then(async () => {
      if (!live) return;
      const h = take(qc, orgId, id);
      if (!h) return;
      const offer = await refresh(qc, h).catch(() => undefined);
      if (!live || !offer?.valid() || Date.now() >= h.deadline) return;
      latest.current.offer({
        intent: offer.intent,
        valid: () => live && offer.valid(),
        returnToSetup: () => {
          const finish = () => {
            if (live && active(qc, h)) latest.current.router.replace(h.source);
          };
          // The router can replace the entry marker. Only the overlay stack knows
          // whether the device page is waiting for a history traversal.
          if (live && active(qc, h) && !popOverlaysThen(finish)) finish();
        },
      });
    });
    window.addEventListener("popstate", onPop);
    window.addEventListener("pagehide", leave);
    return () => {
      leave();
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("pagehide", leave);
    };
  }, [qc, id, orgId]);
}
