import { spawn } from "node:child_process";
import * as observation from "../host-observation.js";
import { HOST_GROUP_GRACE_MS, type HostProcessRecord } from "./records.js";

/**
 * The reaper the lifeline guard starts (`node -e <this> <snapshot> <graceMs>`), detached and outside
 * the service's group. The guard hands it a snapshot of the group's members taken as the lifeline
 * closed (`<pid> <pgid> <start>` lines, from `ps` in UTC). After the grace it reads the process
 * table again and SIGKILLs each process whose pid, group and start time are exactly as in the
 * snapshot. A pid or group id reused in the meantime belongs to a process with another start time
 * and is never signalled. If `ps` fails, nothing is sent.
 */
export const REAPER_SOURCE =
  'const{execFileSync}=require("node:child_process");' +
  "const[snap,ms]=process.argv.slice(1);" +
  'const norm=(l)=>l.trim().replace(/\\s+/g," ");' +
  'const want=new Set(String(snap).split("\\n").map(norm).filter(Boolean));' +
  "setTimeout(()=>{let now;" +
  'try{now=execFileSync("/bin/ps",["-axo","pid=,pgid=,lstart="],{encoding:"utf8",env:{LC_ALL:"C",TZ:"UTC0"}})}catch{return}' +
  'for(const l of now.split("\\n")){const t=norm(l);if(t&&want.has(t)){try{process.kill(Number(t.split(" ")[0]),"SIGKILL")}catch{}}}' +
  "},Number(ms));";

/**
 * The guard that runs in the host service's process before its entry (`--import`). fd 3 is the
 * read end of a pipe whose write end only this program holds. When this program ends in any way
 * (an exit, a crash, SIGKILL), the kernel closes that end and the guard ends the service's group:
 * 1. It snapshots the group's members (pid, group, start time).
 * 2. It starts the {@link REAPER_SOURCE} reaper with that snapshot, detached and outside the group,
 *    so the group's SIGTERM cannot end it and it outlives the service.
 * 3. It sends SIGTERM to the group.
 *
 * After the grace, the reaper SIGKILLs every snapshotted member still running as itself, so a
 * member that ignores SIGTERM is killed even when the service itself exited at once. The
 * launch's token ends the guard as a comment, so the service's command line carries it
 * ({@link sweepHostLeftovers}). The guard never holds the event loop open by itself.
 */
function lifelineGuard(graceMs: number, token: string, observe: boolean, read: boolean): string {
  const ms = Math.max(0, Math.floor(graceMs));
  return (
    'import{Socket}from"node:net";import{spawn,execFileSync}from"node:child_process";' +
    "let released=false;const l=new Socket({fd:3,readable:true,writable:false});" +
    'l.on("error",()=>{});' +
    // No entry code runs until the parent commits the PID and start time.
    'await new Promise(resolve=>{l.once("data",b=>{if(b.toString()!=="G")process.exit(1);resolve()});l.once("end",()=>{if(!released)process.exit(1)});l.resume()});' +
    "released=true;let ending=false;" +
    'const end=()=>{if(ending)return;ending=true;const g=process.pid;let snap="";' +
    'try{snap=execFileSync("/bin/ps",["-axo","pid=,pgid=,lstart="],{encoding:"utf8",env:{LC_ALL:"C",TZ:"UTC0"}})' +
    '.split("\\n").filter((x)=>x.trim().split(/\\s+/)[1]===String(g)).join("\\n")}catch{}' +
    `try{const r=spawn(process.execPath,["-e",${JSON.stringify(REAPER_SOURCE)},snap,"${ms}"],{detached:true,stdio:"ignore",env:{}});r.on("error",()=>{});r.unref()}catch{}` +
    'try{process.kill(-g,"SIGTERM")}catch{}' +
    `setTimeout(()=>{try{process.kill(-g,"SIGKILL")}catch{}process.exit(1)},${ms}).unref()};` +
    'l.once("end",end);l.once("close",end);l.resume();l.unref();' +
    (observe ? observation.MARKER : "") +
    (read ? observation.READ_MARKER : "") +
    `//${token}`
  );
}

/** The node option that loads the lifeline guard before the service's entry. */
export function lifelineImport(
  graceMs: number = HOST_GROUP_GRACE_MS,
  token = "",
  observe = false,
  read = false,
): string {
  return `--import=data:text/javascript,${encodeURIComponent(lifelineGuard(graceMs, token, observe, read))}`;
}

// A suspended service cannot handle EOF on its own lifeline. Arm an
// independent reader before SIGSTOP so supervisor death during the scan
// cannot strand it. This is cleanup only, never an exit receipt.
const FREEZE_GUARD = `
const {execFileSync}=require("node:child_process");
const [pid,start,left,right]=process.argv.slice(1);
let disarmed=false;
process.stdin.on("data",()=>{disarmed=true});
process.stdin.on("error",()=>{});
process.stdin.on("close",()=>{
  if(disarmed)return;
  try {
    const text=execFileSync("/bin/ps",["-ww","-p",pid,"-o","pid=,pgid=,lstart=,command="],
      {encoding:"utf8",env:{LC_ALL:"C",TZ:"UTC0"},timeout:5000});
    const fields=text.trim().split(/\\s+/);
    if(fields[0]===pid && fields[1]===pid &&
       Date.parse(fields.slice(2,7).join(" ")+" GMT")===Number(start) &&
       fields.slice(7).join(" ").includes(left+right))
      process.kill(Number(pid),"SIGKILL");
  } catch {}
});
process.stdin.resume();
`;

export function guardFrozenLeader(rec: HostProcessRecord) {
  // Keep the complete token out of the guard's command line and environment.
  const guard = spawn(
    process.execPath,
    [
      "-e",
      FREEZE_GUARD,
      String(rec.pid),
      String(rec.startMs),
      rec.token.slice(0, 16),
      rec.token.slice(16),
    ],
    {
      detached: true,
      env: {},
      stdio: ["pipe", "ignore", "ignore"],
    },
  );
  guard.on("error", () => {});
  guard.stdin.on("error", () => {});
  if (!guard.pid) throw Error("Cannot protect host suspension");
  return guard;
}
