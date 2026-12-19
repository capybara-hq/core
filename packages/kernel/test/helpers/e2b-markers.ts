import { E2bMarkerSet } from "../../src/sandbox/e2b-markers.js";

/** A test deployment's E2B markers (a fixed marker secret, never a real one). */
export const TEST_E2B_MARKERS = new E2bMarkerSet(Buffer.alloc(32, 5));
