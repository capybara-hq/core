"use client";

import { AppShell, PageLevelContext } from "@capybara-hq/design";
import { QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import DeviceView from "../../app/(app)/devices/[id]/view";
import { pathLevel } from "../../components/shell/levels";
import { SessionContext } from "../../components/shell/session";
import type { Device, DevicePrivateHost } from "../../lib/devices";
import { devicePrivateHostsQuery, deviceProjectsQuery, deviceQuery } from "../../lib/query/devices";
import {
  delegationsQuery,
  machineKeysQuery,
  requestsQuery,
  signingKeysQuery,
} from "../../lib/query/signing";
import { COMMANDS } from "./fixtures";
import { ORG, SESSION, seeded, T } from "./member-pages";
import { sidebarProps } from "./shell-fixture";

/**
 * `/dev/ui/pages/device-owner`: the device page of a computer connected with capybara-device (a
 * device with an owner, device model simplification §6.8), drawn from a seeded query cache in the
 * workspace shell (no kernel): its rules, approvals with two remembered private hosts, and keep
 * awake.
 */

const ID = "dev-mbp";

const DEVICE: Device = {
  id: ID,
  name: "MacBook",
  isDefault: false,
  ownerKind: "personal",
  provider: "device-local",
  providerDisplayName: { en: "capybara-device", zh: "capybara-device" },
  dialIn: true,
  available: true,
  report: {
    revision: "r1",
    description: {
      en: "A computer its owner connected with capybara-device.",
      zh: "所有者用 capybara-device 连接的电脑。",
    },
    home: "/Users/grant",
    limits: [],
    reset: false,
  },
  online: true,
  loggedOut: false,
  machine: {
    id: "m1",
    name: "grant-mbp",
    os: "darwin",
    programVersion: "0.5.0",
    lastSeenAt: T,
  },
  sandbox: {
    network: "open",
    networkCeiling: "open",
    hosts: [],
    ownNetwork: null,
    allowedDomains: [],
    outsideSandbox: true,
    layer: { network: null, outsideSandbox: null },
    pendingNextUse: false,
    pendingFilesReset: false,
    recent: [],
  },
  filesLost: false,
  instance: null,
  limits: { cpu: 0, memoryMb: 0, diskMb: 0, network: { kind: "open-public", hosts: [] } },
  keepAwake: "while-busy",
  hostServices: {
    state: "on",
    services: [
      { id: "browser", digest: `sha256:${"4f9c2b7e1a03".repeat(5)}d6e8` },
      { id: "claude-code", digest: `sha256:${"0b1e8a6f3c52".repeat(5)}a9f1` },
    ],
  },
  createdAt: T,
};

const HOSTS: DevicePrivateHost[] = [
  { id: "h1", host: "nas.lan", approvalId: "ap1", grantedBy: "a1", createdAt: T },
  { id: "h2", host: "192.168.1.20", approvalId: "ap2", grantedBy: "a1", createdAt: T },
];

export function DevicePageCatalog() {
  const [client] = useState(() => {
    const qc = seeded();
    qc.setQueryData(deviceQuery(ORG, ID).queryKey, { device: DEVICE });
    qc.setQueryData(requestsQuery(ORG, ID).queryKey, { signingRequests: [] });
    qc.setQueryData(machineKeysQuery(ORG, ID).queryKey, {
      keys: [],
      signedSubjects: [],
      keysEpoch: null,
    });
    qc.setQueryData(signingKeysQuery(ORG).queryKey, { keys: [] });
    qc.setQueryData(delegationsQuery(ORG, ID).queryKey, { delegations: [] });
    qc.setQueryData(devicePrivateHostsQuery(ORG, ID).queryKey, { items: HOSTS });
    qc.setQueryData(deviceProjectsQuery(ORG, ID).queryKey, {
      projects: [],
      base: "/Users/grant",
      supported: true,
    });
    return qc;
  });
  const { onOpenCommands: _, ...sidebar } = sidebarProps(
    { active: "devices", level: "guest" },
    () => "#",
  );
  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={SESSION}>
        <AppShell sidebar={sidebar} commands={COMMANDS}>
          <PageLevelContext.Provider value={pathLevel(`/devices/${ID}`)}>
            <DeviceView id={ID} />
          </PageLevelContext.Provider>
        </AppShell>
      </SessionContext.Provider>
    </QueryClientProvider>
  );
}
