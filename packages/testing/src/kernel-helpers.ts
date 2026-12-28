/**
 * Helpers for extension tests that run a real kernel: in process (`startTestKernel` +
 * `http.inject`) or as two replicas (`createDualReplicaHarness`). They only use the kernel's public
 * API and HTTP routes, so a plugin's tests can use them without reaching into kernel sources.
 */

export {
  cardRecorded,
  eventsOf,
  truncateTables,
  waitForEvent,
  waitForTerminal,
} from "./kernel-helpers/db.js";
export {
  cookieRequest,
  createAgent,
  createConversation,
  createLocalAccount,
  createOrg,
  enableModelProviders,
  enableOrgExtension,
  joinOrg,
  type KernelRequest,
  type KernelRequestOptions,
  type KernelResponse,
  type LibraryFileUpload,
  login,
  postMessage,
  TEST_PASSWORD,
  uploadLibraryFile,
} from "./kernel-helpers/http.js";
export {
  approveBootstrapReview,
  assertOfflineOfficialMarketplace,
  grantPackageRevision,
  type KernelApp,
  sleep,
  startTestKernel,
  type TestKernel,
  testKernelConfig,
  testKernelConfigInput,
  testKernelOf,
  waitFor,
} from "./kernel-helpers/lifecycle.js";
export {
  clientSocketInodes,
  ownerFromLsof,
  ownerFromSs,
  type ProcTcpRow,
  parseProcTcp,
  pidOwningLocalPort,
} from "./kernel-helpers/port-owner.js";
