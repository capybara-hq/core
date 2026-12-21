import { checkConflictMarkers } from "../conflict-markers.js";
import { report, root } from "./report.js";

report("Conflict markers", checkConflictMarkers(root));
