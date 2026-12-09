import { checkAbortSignalAny } from "../abort-signal-any.js";
import { report, root } from "./report.js";

report("AbortSignal.any", checkAbortSignalAny(root));
