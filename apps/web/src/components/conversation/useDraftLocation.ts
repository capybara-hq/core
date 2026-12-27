"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useSearchParams } from "../../i18n/navigation";
import { replaceAddress } from "../../lib/address";
import type { LocationRef } from "../../lib/conversations";
import type { DeviceProjectList } from "../../lib/devices";
import { retryOnMountOf } from "../../lib/query/client";
import {
  type DraftLocation,
  draftLocationQuery,
  draftReference,
} from "../../lib/query/draft-location";
import { projectBindingKey } from "../../lib/sha256";
import { onForeground } from "../../lib/sse";

/** The first resolved binding stays pinned across agent switches and later cache refreshes. */
export function useDraftLocation(
  orgId: string,
  device: string | null,
  reference: LocationRef | null,
) {
  const qc = useQueryClient();
  const [ref, setRef] = useState(reference);
  const [refused, setRefused] = useState<string>();
  const [picked, setPicked] = useState(device);
  const [project, setProject] = useState<DraftLocation["project"]>(null);
  const query = draftLocationQuery(orgId, ref ?? { locationKey: "", conversationId: "" });
  const read = useQuery({
    ...query,
    enabled: ref !== null,
    retryOnMount: retryOnMountOf(query.queryKey),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // Revalidate the platform record on return just like device discovery. No device scan.
  useEffect(() => {
    if (!ref) return;
    return onForeground((event) => {
      if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted) return;
      const { queryKey } = draftLocationQuery(orgId, ref);
      void qc.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
    });
  }, [orgId, qc, ref]);
  const [binding, setBinding] = useState<DraftLocation>();
  // Next keeps this composer mounted even when the same sidebar link is opened again.
  const search = useSearchParams();
  const route = draftReference(search.get("locationKey"), search.get("conversationId"));
  const address = JSON.stringify(route);
  const [seen, setSeen] = useState(address);
  if (seen !== address) {
    setSeen(address);
    setRef(route);
    setBinding(undefined);
    if (route) {
      setPicked(null);
      setProject(null);
    }
  } else if (ref && !binding && read.isSuccess) setBinding(read.data);
  const matches = (value?: DraftLocation) =>
    !!binding &&
    binding.deviceId === value?.deviceId &&
    binding.project?.name === value.project?.name &&
    binding.project?.path === value.project?.path;
  return {
    ref,
    // An unresolved reference cannot be satisfied by the last-used or default device.
    picked: ref ? (binding?.deviceId ?? "") : picked,
    project: ref ? (binding?.project ?? null) : project,
    pending: !!ref && read.isPending,
    unavailable: !!ref && (!read.isSuccess || !matches(read.data)),
    isCurrent() {
      if (!ref) return true;
      const latest = qc.getQueryState<DraftLocation>(query.queryKey);
      return latest?.status === "success" && matches(latest.data);
    },
    projectRefused:
      !ref &&
      !!picked &&
      !!project &&
      !!refused &&
      refused === projectBindingKey(picked, project.name, project.path),
    refresh(rejectedBinding?: string) {
      // A registered directory may remain listed even after the device narrowed its scope.
      if (rejectedBinding) setRefused(rejectedBinding);
      if (ref) void qc.invalidateQueries({ queryKey: query.queryKey });
    },
    choose(id: string | null, choice: DraftLocation["project"] = null) {
      // An explicit override releases the sidebar link without navigating away from the draft.
      if (ref) {
        const url = new URL(window.location.href);
        url.searchParams.delete("locationKey");
        url.searchParams.delete("conversationId");
        replaceAddress(url.pathname + url.search + url.hash);
        setRef(null);
      }
      setRefused(undefined);
      setPicked(id);
      setProject(choice);
    },
  };
}

export function matchesDraftProject(
  data: DeviceProjectList | undefined,
  pickedProject: DraftLocation["project"],
  refused: boolean,
  extension: string | undefined,
) {
  return (
    pickedProject !== null &&
    data?.supported &&
    !refused &&
    data.projects.some(
      (p) =>
        p.name === pickedProject.name &&
        p.path === pickedProject.path &&
        (extension !== "local-agents" || !p.needsConfirmation),
    )
  );
}
