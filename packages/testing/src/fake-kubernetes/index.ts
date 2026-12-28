/**
 * A fake Kubernetes API server for the kernel's in-house client (spec
 * `2026-12-21-kubernetes-isolation-backend-design`, plan task C1). HTTPS with a generated
 * self-signed certificate (its own CA), a bearer token written to a service account directory
 * like the kubelet's projection, and in memory, per namespace:
 *
 * - `pods` (create, get, list, watch, delete), `leases` (`coordination.k8s.io/v1`: create, get,
 *   list, update, delete), `persistentvolumeclaims` and `networkpolicies` (`networking.k8s.io/v1`:
 *   create, get, list, delete), `resourcequotas` (get, list, watch; set by the test). Any other
 *   verb answers 405. `dryRun=All` runs admission and quota without persisting.
 * - Admission: the pluggable {@link FakeKubernetesOptions.admission} hook (to run the VAP fixtures;
 *   a denial answers like a ValidatingAdmissionPolicy, 422 `Invalid` by default), then quota: a pod
 *   that exceeds a ResourceQuota answers 403 `Forbidden` `exceeded quota: …` as the real quota
 *   admission does. Pods in phase Succeeded / Failed stop counting.
 * - Deleting a Lease (unless `propagationPolicy: Orphan`) deletes the pods that name it in their
 *   `ownerReferences`, as the garbage collector would.
 * - Watch: one global resourceVersion counter and an event history; a watch from a
 *   resourceVersion replays what came after it. {@link FakeKubernetes.expireWatchHistory} makes
 *   every older resourceVersion "too old" (an ERROR event with a 410 Status, as the real server
 *   answers a watch), {@link FakeKubernetes.goneNextWatch} answers the next watch with 410 (HTTP
 *   or event), {@link FakeKubernetes.dropWatches} cuts the open streams, and
 *   {@link FakeKubernetes.bookmark} sends BOOKMARK events to watches that allowed them.
 * - TokenReview (`authentication.k8s.io/v1`) for tokens minted by
 *   {@link FakeKubernetes.mintToken}, bound to a pod like a projected service account token: the
 *   user is `system:serviceaccount:NS:SA` with the `authentication.kubernetes.io/pod-name` /
 *   `pod-uid` extras. A review without audiences checks the API server's own audience; a token
 *   with no audience in common, past its expiry or whose pod is gone does not authenticate.
 * - SelfSubjectAccessReview (`authorization.k8s.io/v1`) answered from an allow list.
 * - Cluster-scoped `get` by name only (no list, no watch): namespaces (`kube-system` is seeded),
 *   RuntimeClasses (`node.k8s.io/v1`) and ValidatingAdmissionPolicies and their bindings
 *   (`admissionregistration.k8s.io/v1`), seeded with {@link FakeKubernetes.setClusterObject}.
 * - `pods/exec` over WebSocket speaking `v5.channel.k8s.io`, scripted by
 *   {@link FakeKubernetes.onExec}.
 *
 * A wrong bearer token answers 401. {@link FakeKubernetes.rotateToken} replaces the token file
 * (atomic rename, as the kubelet's projection swaps it) and from then on accepts only the new
 * token. {@link FakeKubernetes.respondNext}
 * answers the next matching request with raw bytes (oversized or malformed bodies).
 */

export { startFakeKubernetes } from "./server.js";
export type {
  FakeAccessRule,
  FakeAdmission,
  FakeAdmissionRequest,
  FakeAdmissionResult,
  FakeClusterResource,
  FakeExecHandler,
  FakeExecSession,
  FakeKubernetes,
  FakeKubernetesOptions,
  FakeKubernetesRequest,
  FakeKubernetesResource,
  FakeObject,
  FakeRawResponse,
  FakeTokenBinding,
  FakeWatchInfo,
} from "./types.js";
