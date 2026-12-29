import type { WorkKind } from "./lane-groups.js";

/** Produced by the kernel dispatcher. Never derive these keys from child frames or tool input. */
export interface AdmissionIdentity {
  accountId?: string | undefined;
  connectionId?: string | undefined;
  conversationId?: string | undefined;
  /**
   * An identity-source call of a sign-in (start or callback): anyone on the internet can cause one
   * (`GET /auth/sso/:plugin/start` is public), so these calls queue under a principal of their own
   * in the deployment scope, never the service principal other deployment calls (a push
   * provider's, say) wait under. A signed-in link or reauthentication start shares it: the
   * identity point's calls carry no account.
   */
  signIn?: boolean | undefined;
}

/** The principal of every identity-source sign-in call ({@link AdmissionIdentity.signIn}). */
export const ANONYMOUS_IDENTITY_PRINCIPAL = "anonymous-identity";

export interface OrgAdmissionPolicy {
  weight?: number | undefined;
  maxShare?: number | undefined;
}

interface FairKey {
  org: string | undefined;
  principal: string;
  conversation: string | undefined;
}

export function fairnessKey(org: string | undefined, identity?: AdmissionIdentity): FairKey {
  if (identity?.signIn) {
    return { org, principal: ANONYMOUS_IDENTITY_PRINCIPAL, conversation: undefined };
  }
  if (identity?.connectionId) {
    return {
      org,
      principal: `connection:${identity.connectionId}`,
      conversation: identity.conversationId,
    };
  }
  if (identity?.accountId) {
    return {
      org,
      principal: `account:${identity.accountId}`,
      conversation: identity.conversationId,
    };
  }
  // Each org (and the deployment scope) has one service principal with the ordinary caps.
  return { org, principal: "service", conversation: undefined };
}

interface Reservation extends FairKey {
  deviceStream?: "foreground" | "other";
  work: WorkKind;
  policy: OrgAdmissionPolicy | undefined;
}

export interface FairRequest extends Reservation {
  /** Succeeds only if its own group can claim a lane and the request is still live. */
  admit(): boolean;
}

interface Limits {
  maxQueued: number;
  maxQueuedPerOrg: number;
  maxQueuedPerPrincipal: number;
  maxUnaryPerPrincipal: number;
  maxStreamsPerPrincipal: number;
}

type Counts = Record<WorkKind, number>;
const counts = (): Counts => ({ unary: 0, stream: 0 });
const total = (value: Counts): number => value.unary + value.stream;

class Principal {
  readonly conversations = new Map<string | undefined, Set<FairRequest>>();
  readonly running = counts();
  queued = 0;
}

class Org {
  readonly principals = new Map<string, Principal>();
  readonly running = counts();
  readonly queued = counts();
  credit = 0;
}

function rotate<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.delete(key)) return;
  map.set(key, value);
}

/** One queue per extension and replica. It accounts for reservations across revision cutover. */
export class FairQueue {
  // Account and connection IDs cross org groups. The unqualified service identity is org-local.
  private readonly deviceStreams = new Map<string, { total: number; foreground: number }>();
  private readonly orgs = new Map<string | undefined, Org>();
  private readonly waiting = new Map<string | undefined, Org>();
  private readonly activeOrgs = counts();
  private readonly running = counts();
  private queued = 0;

  get size(): number {
    return this.queued;
  }

  isFull(key: FairKey, limits: Limits): boolean {
    const org = this.orgs.get(key.org);
    return (
      this.queued >= limits.maxQueued ||
      (org !== undefined && total(org.queued) >= limits.maxQueuedPerOrg) ||
      (org?.principals.get(key.principal)?.queued ?? 0) >= limits.maxQueuedPerPrincipal
    );
  }

  /** Calls of this kind reserved across every org and principal. */
  reserved(work: WorkKind): number {
    return this.running[work];
  }

  principalReserved(call: Reservation): number {
    return this.orgs.get(call.org)?.principals.get(call.principal)?.running[call.work] ?? 0;
  }

  private deviceKey(call: Reservation) {
    return call.principal === "service" ? `service:${call.org ?? ""}` : call.principal;
  }

  blockedBy(
    call: Reservation,
    limits: Limits,
    capacity: number,
    foregroundLimit = 8,
  ): "principal" | "org" | undefined {
    const { work } = call;
    const org = this.orgs.get(call.org);
    const limit = work === "unary" ? limits.maxUnaryPerPrincipal : limits.maxStreamsPerPrincipal;
    if (call.deviceStream) {
      const used = this.deviceStreams.get(this.deviceKey(call));
      if (
        used &&
        (used.total >= limits.maxStreamsPerPrincipal ||
          (call.deviceStream === "foreground" && used.foreground >= Math.min(8, foregroundLimit)))
      )
        return "principal";
    }
    if (this.principalReserved(call) >= limit) return "principal";
    if (!org || org.running[work] === 0) return;
    const share = call.policy?.maxShare ?? (this.activeOrgs[work] > 1 ? 0.6 : 1);
    if (org.running[work] >= Math.max(1, Math.floor(capacity * share))) return "org";
  }

  private state(key: FairKey): { org: Org; principal: Principal } {
    let org = this.orgs.get(key.org);
    if (!org) {
      org = new Org();
      this.orgs.set(key.org, org);
    }
    let principal = org.principals.get(key.principal);
    if (!principal) {
      principal = new Principal();
      org.principals.set(key.principal, principal);
    }
    return { org, principal };
  }

  private prune(key: FairKey, org: Org, principal: Principal): void {
    if (principal.queued === 0 && total(principal.running) === 0) {
      org.principals.delete(key.principal);
    }
    if (total(org.queued) === 0) {
      org.credit = 0;
      this.waiting.delete(key.org);
      if (total(org.running) === 0) this.orgs.delete(key.org);
    }
  }

  add(request: FairRequest): () => void {
    const { org, principal } = this.state(request);
    let conversation = principal.conversations.get(request.conversation);
    if (!conversation) {
      conversation = new Set();
      principal.conversations.set(request.conversation, conversation);
    }
    conversation.add(request);
    principal.queued++;
    if (org.queued[request.work] + org.running[request.work] === 0) this.activeOrgs[request.work]++;
    org.queued[request.work]++;
    this.queued++;
    this.waiting.set(request.org, org);
    return () => this.remove(request);
  }

  private remove(request: FairRequest): void {
    const org = this.orgs.get(request.org);
    const principal = org?.principals.get(request.principal);
    const conversation = principal?.conversations.get(request.conversation);
    if (!org || !principal || !conversation?.delete(request)) return;
    if (conversation.size === 0) principal.conversations.delete(request.conversation);
    principal.queued--;
    org.queued[request.work]--;
    if (org.queued[request.work] + org.running[request.work] === 0) this.activeOrgs[request.work]--;
    this.queued--;
    this.prune(request, org, principal);
  }

  reserve(call: Reservation): () => void {
    const { org, principal } = this.state(call);
    if (org.queued[call.work] + org.running[call.work] === 0) this.activeOrgs[call.work]++;
    org.running[call.work]++;
    principal.running[call.work]++;
    this.running[call.work]++;
    const key = call.deviceStream ? this.deviceKey(call) : undefined;
    if (key !== undefined) {
      const used = this.deviceStreams.get(key) ?? { total: 0, foreground: 0 };
      used.total++;
      if (call.deviceStream === "foreground") used.foreground++;
      this.deviceStreams.set(key, used);
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.running[call.work]--;
      if (key !== undefined) {
        const used = this.deviceStreams.get(key);
        if (used) {
          if (call.deviceStream === "foreground") used.foreground--;
          if (--used.total === 0) this.deviceStreams.delete(key);
        }
      }
      org.running[call.work]--;
      if (org.queued[call.work] + org.running[call.work] === 0) this.activeOrgs[call.work]--;
      principal.running[call.work]--;
      this.prune(call, org, principal);
    };
  }

  admitNext(): boolean {
    for (let remaining = this.waiting.size; remaining > 0; remaining--) {
      const first = this.waiting.entries().next();
      if (first.done) return false;
      const [key, org] = first.value;
      if (this.tryAdmitFromOrg(key, org)) return true;
      // Blocked traffic earns no credit while other orgs run.
      org.credit = 0;
      rotate(this.waiting, key, org);
    }
    return false;
  }

  private tryAdmitFromOrg(key: string | undefined, org: Org): boolean {
    for (const [principalKey, principal] of org.principals) {
      for (const [conversationKey, conversation] of principal.conversations) {
        const request = this.tryAdmitFromConversation(conversation);
        if (!request) continue;
        if (org.credit <= 0) org.credit = request.policy?.weight ?? 1;
        org.credit--;
        this.remove(request);
        rotate(principal.conversations, conversationKey, conversation);
        rotate(org.principals, principalKey, principal);
        if (org.credit <= 0) rotate(this.waiting, key, org);
        return true;
      }
    }
    return false;
  }

  private tryAdmitFromConversation(conversation: Set<FairRequest>): FairRequest | undefined {
    // A full unary slot cannot block a ready stream in the same conversation.
    const tried = new Set<WorkKind | "foreground">();
    for (const request of conversation) {
      // A viewer can use the stream capacity protected from long foreground calls.
      const kind = request.deviceStream === "foreground" ? "foreground" : request.work;
      if (tried.has(kind)) continue;
      tried.add(kind);
      if (request.admit()) return request;
    }
    return undefined;
  }
}
