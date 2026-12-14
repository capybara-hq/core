import { type ChildProcess, fork } from "node:child_process";
import { lstatSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecRequest, ExecResult, OperationRules } from "@capybara-hq/plugin-sdk";
import { type InstalledDeadline, remaining } from "../deadlines.js";
import type { FixedRules } from "../rules/fixed.js";
import { effectiveWriteRoots } from "../rules/write-roots.js";
import { attachExecTimings, phaseClock } from "./exec-timing.js";
import { linuxBinaries } from "./linux-binaries.js";
import { LINUX_GUARDIAN } from "./linux-orphans.js";
import {
  CommandOverlay,
  OVERLAY_MOUNTER,
  OVERLAY_PYTHON,
  type OverlayReport,
  type OverlaySeams,
} from "./linux-overlay.js";
import { linuxHostSocketMasks } from "./linux-service-sockets.js";
import { linuxDenyWrite, linuxServiceDenyWrite } from "./linux-write-denies.js";
import { verifyMacCompletion } from "./mac-orphans.js";
import { SandboxRuntimeError } from "./operation-types.js";
import {
  askAllFor,
  emptyGitSequencers,
  networkReport,
  PRIVATE_HOST_GUARD_SOURCE,
  privateHostSpec,
  privateTempParent,
  runtimeConfig,
  sandboxEnv,
  sandboxShellPrefix,
} from "./runtime-config.js";
import { acquireSealedRuntime, type SealedRuntime, stagePrivateSource } from "./runtime-source.js";
import {
  ENV_NAME_RE,
  macUserTempDir,
  OutputCap,
  prepareSandboxHome,
  restrictedToolHomes,
  sandboxHomeEnv,
  shellQuote,
} from "./shared.js";

export interface TrustedLaunchIdentity {
  pid: number;
  token: string;
  /** Linux guardian and its single-launch completion commitment. */
  session?: { sid: number; boot: string; commitment: string };
  /**
   * When the launch happened (wall clock, epoch ms), read by the worker next to its spawn: the
   * launched process started at or just before it. With the pid it identifies that process after a
   * restart (macOS orphan reaping, mac-orphans.ts); a leader at that pid that started later is
   * another process.
   */
  launchedAtMs?: number;
  /** Descendants observed before killing a Darwin tree, including other sessions. */
  tracked?: number[];
  incompleteTree?: boolean;
}

/**
 * One command for the operation worker (trusted construction; macOS and Linux). Every sandboxed
 * command runs through `@anthropic-ai/sandbox-runtime` (Seatbelt on macOS, bubblewrap in the
 * connection's network namespace on Linux) with the configuration {@link runtimeConfig} builds
 * from the operation's `rules` inside the machine's `fixed` rules; `rules.outsideSandbox` runs it
 * unwrapped, with the device program's environment minus every `CAPYBARA_` variable
 * ({@link escalatedEnvironment}). Whether such a call may run (the owner's consent) is decided
 * before the request is built.
 */
export interface MacWorkerRequest {
  grant?: InstalledDeadline;
  outsideBinding?: string;
  /** Test seam at the final private IPC boundary. */
  beforeExecuteSend?: () => Promise<void>;
  kind: "exec";
  /** The operation's identity (its id and admission deadline, read by the supervisor). */
  deviceId: string;
  tag: string;
  admitBeforeMs: number;
  rules: OperationRules;
  fixed: FixedRules;
  args: Omit<ExecRequest, "tag" | "actor" | "rules" | "background">;
  stateDir: string;
  /** Private per-device receipt prefix, supplied by the durable supervisor only. */
  linuxReceiptPrefix?: string;
  /**
   * The runtime hash this process verified. A sandboxed launch
   * runs only the sealed runtime with exactly this hash; absent, it is refused.
   */
  runtimeHash?: string;
  beforeLaunch: () => Promise<void>;
  onLaunch: (identity: TrustedLaunchIdentity) => Promise<void>;
  onOutput?: (bytes: Buffer, stream?: "stdout" | "stderr") => void | Promise<void>;
  /** Trusted background-only artifact configuration; never decoded from command text. */
  managedOutput?: { outputPath: string; artifactRoot: string; artifactMount?: string };
  onDiagnostic?: (text: string) => void;
  onOutputFlow?: (info: {
    frameBytes: number;
    bufferedBytes: number;
    producerLimit: number;
  }) => void;
  onTreeObserved?: () => void;
  onControl?: (event: "cancelled" | "process-exit") => void;
  onRuntimeReady?: (info: { pid: number; proxyUrl: string }) => Promise<void>;
  /**
   * A test seam (trusted construction): the home and environment whose version managers a
   * sandboxed exec uses (default: this process's own).
   */
  toolHome?: { home: string; env: Record<string, string | undefined> };
  /**
   * The device's sandbox home (`<dir>/home`, `deviceSandboxHome`; trusted construction by the
   * host backend): a sandboxed exec's HOME and XDG base directories, writable for that command.
   * Absent: HOME stays the working directory.
   */
  sandboxHome?: string;
  /**
   * The connection's temporary directory (trusted construction; default: this connection's own,
   * `capybara-op-<deviceId>` in the user's temporary directory, {@link privateTempParent}).
   */
  tempDir?: string;
  /**
   * A device service's launch (trusted construction, `services/mac-launcher.ts`; browser use spec
   * §5): TMPDIR is `tmpDir` (inside the service's state directory, one of its write roots), its
   * `writeRoots` are writable (trusted, `RuntimePlace.serviceWrite`; `rules.writeRoots` stays
   * empty), and the service may bind and reach unix sockets under `unixSockets` (its state
   * directory) and register Chromium's Mach services ({@link macServiceMachRules}); nothing else.
   */
  service?: { tmpDir: string; unixSockets: readonly string[]; writeRoots: readonly string[] };
  /**
   * Linux: the pid of the connection's network namespace holder (`ConnectionNetns`), which
   * every sandboxed command and service of the connection joins (one shared loopback). A
   * sandboxed Linux launch without it is refused.
   */
  linuxNetnsPid?: number;
  /**
   * Linux: the connection's overlay directory (trusted construction; outside every write root).
   * Each write root of a sandboxed command is an overlay whose upper and work directories are made
   * here; the device merges what it vets into the root (`linux-overlay.ts`). Required for a
   * sandboxed Linux command with write roots.
   */
  overlayDir?: string;
  /** Linux: the interpreter of the overlay lister (default `/usr/bin/python3`). */
  pythonPath?: string;
  /**
   * A background command (trusted construction): on Linux its overlay is also merged while it
   * runs, every 2 s. `managedOutput` implies it.
   */
  background?: boolean;
  /** Linux: test seams of the overlay merge. Never set in production. */
  overlaySeams?: OverlaySeams;
  /** Linux: the connection's case-folding answers per write root (`ignoresCase`, probed once). */
  caseFolding?: Map<string, boolean>;
  /**
   * Whether this command's backend still wants a spare worker for its next command (trusted
   * construction; false once the backend is disposed, read again after every step of a spare's
   * start). Absent: it does.
   */
  spareWorker?: () => boolean;
}
export interface MacWorkerHandle {
  ready: Promise<void>;
  completion: Promise<ExecResult>;
  cancel(reason: string, graceMs?: number): Promise<void>;
  refreshDeadline?: (grant: InstalledDeadline) => Promise<void>;
}
/** Coalesce an active owned cancellation; a failed attempt never becomes a cached outcome. */
export function createCancellationAttempt(
  attempt: (graceMs: number) => Promise<void>,
): (graceMs: number) => Promise<void> {
  let pending: Promise<void> | undefined;
  return (graceMs) => {
    if (!pending)
      pending = attempt(graceMs).finally(() => {
        pending = undefined;
      });
    return pending;
  };
}

/**
 * The Mach service names a device service may register and look up besides the base profile's
 * (core#843): exactly the one kind the full Chromium build (Playwright's Chrome for Testing,
 * bundle id `com.google.chrome.for.testing`) needs to start,
 * `com.google.chrome.for.testing.MachPortRendezvousServer.<pid>`: the browser process registers
 * it, its helper processes (renderer, GPU, network) look it up to receive their task ports. The
 * pid is only known at run time, hence a prefix ending in the kind's own dot. The server accepts
 * only children the browser launched itself (it checks the client's audit token), so looking up
 * another browser's server reaches nothing.
 *
 * Deliberately not granted: `com.google.chrome.for.testing.apps.<hash>`, a profile's app-shim /
 * second-launch listener. The browser starts without it (its check-in failing is not fatal), and
 * its lookup would let a confined service reach a Chrome for Testing the person runs outside the
 * device (one that opens URLs on request, outside the device's network rules). Nothing broader
 * either: no other Chromium or Google name, no `*`, and only for device service launches
 * (`MacWorkerRequest.service`, built only by the service launcher), never an agent command. A
 * registration is only a name in the per-user bootstrap namespace; it grants no file or network
 * reach, so the service's confinement is otherwise the base profile's.
 */
export const MAC_SERVICE_CHROMIUM_MACH_NAMES: readonly string[] = Object.freeze([
  "com.google.chrome.for.testing.MachPortRendezvousServer.*",
]);

/** The Mach rules a device service launch adds to its network config ({@link MAC_SERVICE_CHROMIUM_MACH_NAMES}). */
export function macServiceMachRules(network: { allowMachLookup?: unknown }): {
  allowMachLookup: string[];
  allowMachRegister: string[];
} {
  const lookup = Array.isArray(network.allowMachLookup)
    ? (network.allowMachLookup as string[])
    : [];
  return {
    allowMachLookup: [...lookup, ...MAC_SERVICE_CHROMIUM_MACH_NAMES],
    allowMachRegister: [...MAC_SERVICE_CHROMIUM_MACH_NAMES],
  };
}

/** The environment of an escalated call: the device program's, minus every `CAPYBARA_` variable. */
export function escalatedEnvironment(
  env: NodeJS.ProcessEnv,
  own: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && !/^CAPYBARA_/i.test(key)) out[key] = value;
  return { ...out, ...own };
}

/**
 * A detached gate owns the command's future PID and session. Only the private
 * pipe can release it. EOF, including loss of the supervisor during setup, cannot.
 * Apply the caller's extra environment (including loader options) only at release.
 * Keep it off the command line, as with the original direct spawn.
 */
const LAUNCH_GATE = `
while IFS= read -r -d "" assignment <&3; do
  if [[ -z "$assignment" ]]; then
    exec 3<&-
    if (( $# > 1 )); then export -- "\${@:2}" || exit 125; fi
    exec /bin/bash -c 'builtin printf R >&4 || exit 125; exec 4>&-; '"$1"
  fi
  set -- "$@" "$assignment"
done
exit 125`;

/** The JVM proxy agent the sandbox runtime points sandboxed JVMs at, inside its package. */
export const JAVA_PROXY_AGENT_JAR = "vendor/java-proxy-agent/srt-proxy-agent.jar";
/**
 * The fixed private worker bootstrap (a runtime-manifest helper entry). Linux supervisor
 * commands use LINUX_GUARDIAN for cancellation and tree completion. For other launches a
 * kill (cancel, timeout,
 * stop) first stops the launched command's descendant tree by parent pid (`stopTree`: top down,
 * each process stopped before its children are read, so a pid is never reused under it), then
 * kills that tree and the owned groups. Once the launched process has exited and its group is
 * gone, `settle` closes the stdio pipes after a short bounded grace, so a process that escaped
 * (one reparented to launchd before the walk) cannot hold the call or the worker open. Pipes
 * already closed need no grace: the worker's `stop` after a finished command ends at once (the
 * grace used to hold every command's answer for about 300 ms).
 * Darwin answers a group signal with EPERM (not ESRCH) while the group holds only dead members
 * (zombies not yet reaped, or processes exiting), so `signalGroup` counts EPERM as gone when a
 * process snapshot shows no live member of the group; EPERM with a live member still fails.
 * A runtime without the network patch (`resolvedAddressStrict`, `fakeIpDoh` and `allowResolved`
 * in its schema) or the write rules patch (`writeRegexRules` keeping a rule's `vnodeType`) is
 * refused before it starts: its proxy would skip the address rules, or its profile would drop the
 * git rules, so the self-check fails and the device reports no sandbox support.
 * The worker sets the runtime's `network.allowResolved` to the private-host predicate
 * ({@link PRIVATE_HOST_GUARD_SOURCE}) built from the init message's `privateHosts`; what it records
 * (deduplicated, at most 20 per list) comes back with the completion as `network`.
 */
export const WORKER = `import {pathToFileURL} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFileSync,readlinkSync} from 'node:fs';
import * as net from 'node:net';
import {networkInterfaces} from 'node:os';
const interfaces=()=>Object.values(networkInterfaces()).flatMap(entries=>entries?.map(e=>e.address)??[]);
const gate=${JSON.stringify(LAUNCH_GATE)};
let permitted=false,guarded=false,guardianEvidence='';
let manager,initialized=false,wrapped=false,closing=false,full=false,child,childClosed,timer,timeoutRequested=false,killed=false,exited=false,forced=false,settling=false,settleTimer,closed=false,loaded;
let cutoff,expiry,withdrawal,terminal,deadlineSignal=false;
// Latch the first observation. A timer requests cancellation, but only a matching
// kill signal at exit proves it won the race with an already completed command.
function finishCommand(cause){
 if(terminal)return;
 terminal=cause;clearTimeout(timer);clearTimeout(expiry);
 timeoutRequested=cause==='timeout';killed=cause==='cancelled';
}
function left(c){
 const dt=Number(process.hrtime.bigint())/1e6-c.mono;
 const wall=Date.now()-c.wall;
 if(!(dt>=0&&wall>=0&&Math.abs(wall-dt)<=50))return 0;
 return Math.floor(c.ms-Math.max(wall,dt));
}
function enforce(){
 clearTimeout(expiry);
 if(!cutoff||closed)return;
 const ms=left(cutoff);
 if(ms>0){expiry=setTimeout(enforce,Math.min(250,ms));return;}
 finishCommand('cancelled');
 try{signalOwned();settle();}catch{expiry=setTimeout(enforce,100);}
}
const owned=new Map(),signaled=new Set(),report={asks:new Set(),privateAccess:new Set()};
const record=(list,host)=>{const s=report[list];if(s&&s.size<20)s.add(host);};
let credit,sequence=0,outputFailed=false,outputDone=Promise.resolve();
async function collect(stream){
 try{for await(const chunk of stream){
  for(let offset=0;offset<chunk.length;offset+=65536){
   if(outputFailed)continue;
   const data=chunk.subarray(offset,offset+65536);const seq=sequence++;
   const bufferedBytes=chunk.length+stream.readableLength;if(bufferedBytes>262144)throw Error('Managed producer buffer exceeded bound');
   send({event:'output-flow',frameBytes:data.length,bufferedBytes,producerLimit:262144});
   await new Promise((resolve,reject)=>{credit={seq,resolve,reject};send({event:'output',stream:'stdout',seq,data:data.toString('base64')});});
  }
 }}catch(error){if(forced)return;const alreadyFailed=outputFailed;outputFailed=true;stream.resume();if(!alreadyFailed)send({event:'error',message:'Managed producer failed'});}
}
const send=value=>{if(process.connected)process.send(value,()=>{});};
function stopTree(freeze=true){
 if(!child?.pid||child.exitCode!==null||child.signalCode!==null)return [];
 if(freeze)try{process.kill(child.pid,'SIGSTOP');}catch{return [];}
 const tree=new Set([child.pid]);let complete=false;
 for(let round=0;round<64;round++){
  const ps=spawnSync('/bin/ps',['-axo','pid=,ppid='],{encoding:'utf8',timeout:5000});
  if(ps.status!==0||ps.stderr||!ps.stdout.trim()||ps.stdout.trim().split('\\n').some(line=>!/^\\s*\\d+\\s+\\d+\\s*$/.test(line))){send({event:'diagnostic',text:'Descendant snapshot failed'});break;}
  const found=[];
  for(const line of ps.stdout.split('\\n')){const [pid,ppid]=line.trim().split(/\\s+/).map(Number);if(pid>1&&tree.has(ppid)&&!tree.has(pid))found.push(pid);}
  if(!found.length){complete=true;break;}
  for(const pid of found){if(freeze)try{process.kill(pid,'SIGSTOP');}catch(error){if(error.code==='ESRCH')continue;}tree.add(pid);}
 }
 if(process.platform==='darwin')send({event:'tracked',pids:[...tree].slice(1),complete});
 return [...tree];
}
function deadGroup(pgid){
 const ps=spawnSync('/bin/ps',['-axo','pgid=,stat='],{encoding:'utf8',timeout:5000});
 if(ps.status!==0)return false;
 for(const line of ps.stdout.split('\\n')){const [group,stat='']=line.trim().split(/\\s+/);if(Number(group)===pgid&&!stat.startsWith('Z')&&!stat.includes('E'))return false;}
 return true;
}
function signalGroup(pgid,signal){try{process.kill(-pgid,signal);return true;}catch(error){if(error.code==='ESRCH'||(error.code==='EPERM'&&deadGroup(pgid)))return false;throw error;}}
function signalOwned(signal='SIGKILL',deadline=false){
 if(guarded){if(!exited&&child?.stdio[5]?.writable)child.stdio[5].write(signal==='SIGTERM'?'T':deadline?'D':'K');return;}
 if(signal==='SIGTERM'&&process.platform==='darwin')stopTree(false);
 if(signal==='SIGKILL')for(const pid of stopTree())try{
  process.kill(pid,'SIGKILL');if(deadline&&pid===child.pid)deadlineSignal=true;
 }catch{}
 for(const pid of owned.keys()){
  if(signaled.has(pid))continue;
  const sent=signalGroup(pid,signal);
  if(deadline&&pid===child.pid&&sent)deadlineSignal=true;
  if(!sent||signal==='SIGKILL')signaled.add(pid);
 }
}
function deadlineWon(){
 return timeoutRequested&&(guarded?guardianEvidence[65]==='T':deadlineSignal&&child.signalCode==='SIGKILL');
}
function settle(){
 if(!child||closed||settling||!exited)return;settling=true;
 const started=Date.now();let goneAt=0;
 const tick=()=>{
  // A healthy sink may hold credit beyond the deadline. Only force a stalled
  // pipe after the sink has drained, or when the owner explicitly cancels it.
  if(credit&&!killed&&!closing&&!deadlineWon()){settleTimer=setTimeout(tick,50);return;}
  let gone=false;try{gone=!signalGroup(child.pid,0);}catch{}
  const now=Date.now();if(gone&&!goneAt)goneAt=now;
  if((goneAt&&now-goneAt>=250)||now-started>=5000){
   forced=true;if(credit){const pending=credit;credit=undefined;pending.reject(Error('Owned output closed after cancellation'));}
   child.stdout.destroy();child.stderr.destroy();return;
  }
  settleTimer=setTimeout(tick,50);
 };
 settleTimer=setTimeout(tick,50);
}
async function stop(){
 if(closing)return;closing=true;finishCommand('cancelled');
 if(credit){outputFailed=true;const pending=credit;credit=undefined;pending.reject(Error('Owned output channel closed'));child?.stdout.resume();}
 try{signalOwned();}catch(error){closing=false;send({event:'error',message:'Owned cancellation remains pending: '+error.code});return;}
 settle();await childClosed;owned.clear();await manager?.reset();process.disconnect?.();
}
async function load(message){let schema,fsSchema;({SandboxManager:manager,NetworkConfigSchema:schema,FilesystemConfigSchema:fsSchema}=await import(pathToFileURL(message.runtime)));if(!(schema?.shape?.resolvedAddressStrict&&schema?.shape?.fakeIpDoh&&schema?.shape?.allowResolved&&schema?.shape?.linuxNsenterPath))throw Error('The sandbox runtime lacks the network patch');const probe=fsSchema?.safeParse?.({denyRead:[],allowWrite:[],denyWrite:[],writeRegexRules:[{action:'deny',operations:['file-write*'],regex:'^/probe$',vnodeType:'DIRECTORY'}]});if(!probe?.success||probe.data?.writeRegexRules?.[0]?.vnodeType!=='DIRECTORY')throw Error('The sandbox runtime lacks the write rules patch');if(process.platform==='linux'){const overlays=fsSchema.safeParse({denyRead:[],allowWrite:[],denyWrite:[],linuxOverlays:[{path:'/p',merged:'/m'}],linuxOverlayLauncher:['/l']});if(overlays.data?.linuxOverlays?.[0]?.merged!=='/m'||overlays.data?.linuxOverlayLauncher?.[0]!=='/l')throw Error('The sandbox runtime lacks the Linux overlay patch');}loaded=message.runtime;}
process.on('disconnect',stop);process.on('SIGTERM',stop);
process.on('message',async message=>{try{
 if(message.type==='output-ack'){
  if(credit && credit.seq===message.seq){const pending=credit;credit=undefined;if(message.ok)pending.resolve();else{outputFailed=true;pending.reject(Error('Managed sink failed'));child?.stdout.resume();}}
 }else if(message.type==='load'){
  if(initialized||loaded!==undefined)throw Error('Worker preload is immutable');await load(message);send({event:'loaded'});
 }else if(message.type==='init'){
  if(initialized)throw Error('Worker initialization is immutable');initialized=true;full=message.full;
  const t={};let at=performance.now();
  if(full&&loaded)throw Error('An outside-sandbox call never enters a runtime worker');
  // Only the sandboxed command joins the connection namespace. The proxy needs the device's interfaces.
  if(!full&&process.platform==='linux'&&readlinkSync('/proc/self/ns/net')!==readlinkSync('/proc/'+process.ppid+'/ns/net'))
    throw Error('Sandbox proxy worker is outside the device network namespace');
  if(!full){if(loaded===undefined){await load(message);t.import=performance.now()-at;}else if(loaded!==message.runtime)throw Error('Preloaded runtime mismatch');at=performance.now();message.config.network.allowResolved=${PRIVATE_HOST_GUARD_SOURCE}(message.privateHosts,net,record,interfaces);const deps=manager.checkDependencies();if(!manager.isSupportedPlatform()||deps.errors?.length)throw Error('Unsupported sandbox runtime: '+(deps.errors||[]).join('; '));await manager.initialize(message.config,message.askAll?async()=>true:undefined,false);t.initialize=performance.now()-at;}
  send({event:'ready',t,proxyUrl:full?'':'http://srt:'+manager.getProxyAuthToken()+'@127.0.0.1:'+manager.getProxyPort()});
 }else if(message.type==='wrap'){
  if(!initialized||wrapped)throw Error('One command per worker');wrapped=true;
  const script=full?message.script:await manager.wrapWithSandbox(message.script,'/bin/bash');send({event:'wrapped',script});
 }else if(message.type==='prepare'){
  if(!wrapped||child||closing)throw Error('Immutable worker already consumed');
  const token=randomUUID();
  const command=['/bin/bash','--noprofile','--norc','-p','-c',gate,'launch',message.script];
  guarded=process.platform==='linux'&&!!message.linuxReceiptPrefix;
  const argv=guarded?[${JSON.stringify(OVERLAY_PYTHON)},'-I','-S','-c',${JSON.stringify(LINUX_GUARDIAN)},message.linuxReceiptPrefix+token,...command]:command;
  const stdio=['ignore','pipe','pipe','pipe','pipe'];
  if(guarded)stdio.push('pipe','pipe');
  child=spawn(argv[0],argv.slice(1),{cwd:message.cwd,env:message.env,detached:true,stdio});
  child.once('error',error=>send({event:'error',message:String(error)}));
  child.stdio[3].on('error',error=>{if(!killed&&!closing&&!timeoutRequested)send({event:'error',message:String(error)});});
  const identity={pid:child.pid,token,launchedAtMs:Date.now()};if(!identity.pid)throw Error('Missing trusted launch identity');
  owned.set(identity.pid,identity.token);
  child.stdio[4].on('error',()=>{});
  child.stdio[4].once('data',data=>{if(permitted&&data.toString()==='R')send({event:'started',token:identity.token});});
  childClosed=new Promise(resolve=>child.once('close',async code=>{closed=true;clearTimeout(expiry);clearTimeout(timer);clearTimeout(settleTimer);await outputDone;
   if(guarded&&(guardianEvidence.length!==66||guardianEvidence[64]!=='E'||!['!','S','T'].includes(guardianEvidence[65]))){send({event:'error',message:'Linux guardian did not confirm process-tree exit'});resolve();return;}
   const timedOut=deadlineWon();
   send({event:'completed',forced,code:guarded&&guardianEvidence[65]!=='!'?null:code,timedOut,killed,outputFailed,network:full?undefined:{asks:[...report.asks],privateAccess:[...report.privateAccess]}});resolve();}));
  child.once('exit',code=>{exited=true;finishCommand('exited');send({event:'process-exit',code,killed});try{signalOwned();}catch(error){send({event:'error',message:'Owned group cleanup pending: '+error.code});}settle();});
  if(message.managed){
    if(child.stdout.readableHighWaterMark>65536)throw Error('Unbounded managed producer buffer');
    outputDone=collect(child.stdout);let diagnosticBytes=0;child.stderr.on('data',bytes=>{diagnosticBytes+=bytes.length;if(diagnosticBytes<=65536)send({event:'diagnostic',text:bytes.toString()});});
  }else for(const stream of ['stdout','stderr'])child[stream].on('data',bytes=>{child[stream].pause();if(!process.connected){child[stream].resume();return;}process.send({event:'output',stream,data:bytes.toString('base64')},()=>child[stream].resume());});
  timer=setTimeout(()=>{finishCommand('timeout');try{signalOwned('SIGKILL',true);}catch(error){send({event:'error',message:'Owned timeout cancellation pending: '+error.code});}settle();},message.timeoutMs);
  withdrawal=message.withdrawal;cutoff=message.cutoff;
  enforce();
  if(!guarded)send({event:'launched',...identity});
  else{
   const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
   for(const fd of [5,6])child.stdio[fd].on('error',()=>{});
   child.stdio[6].on('data',chunk=>{
    guardianEvidence+=chunk.toString('ascii');
    if(guardianEvidence[64]==='E')finishCommand('exited');
    if(identity.session||guardianEvidence.length<64)return;
    identity.session={sid:child.pid,boot,commitment:guardianEvidence.slice(0,64)};
    send({event:'launched',...identity});
   });
  }
 }else if(message.type==='execute'){
  if(!child||permitted||owned.get(child.pid)!==message.token)throw Error('Invalid launch permission');
  if(killed||closing||timeoutRequested||exited)return;
  if(withdrawal){
    const {consent,withdrawals}=JSON.parse(readFileSync(withdrawal.file,'utf8'));
    if(!consent.outsideSandbox||consent.epoch+'.'+withdrawals.outsideSandbox!==withdrawal.binding)throw Error('Outside execution withdrawn');
  }
  if(cutoff&&!(left(cutoff)>0)){enforce();return;}
  permitted=true;
  child.stdio[3].end(Object.entries(message.extraEnv).map(([key,value])=>key+'='+value+'\\0').join('')+'\\0');
 }else if(message.type==='refresh-deadline'){
  const next=message.cutoff;
  if(!permitted||closing||terminal||!cutoff||!(left(cutoff)>0)||!(left(next)>0)||
    next.lineageId!==cutoff.lineageId||!(next.revision>cutoff.revision)||next.expiresAt<cutoff.expiresAt)
      throw Error('Invalid or expired worker refresh');
  cutoff=next;enforce();send({event:'refreshed-'+next.revision});
 }else if(message.type==='cancel'){
  finishCommand('cancelled');try{if(message.graceMs>0&&child){signalOwned('SIGTERM');const force=setTimeout(()=>{try{signalOwned();}catch(error){send({event:'error',message:'Owned graceful cancellation pending: '+error.code});}},message.graceMs);childClosed.finally(()=>clearTimeout(force));}else signalOwned();send({event:'cancelled',ok:true});}catch(error){send({event:'cancelled',ok:false,message:'Owned cancellation pending: '+error.code});}settle();
 }else if(message.type==='register'){
  if(!Number.isSafeInteger(message.pid)||message.pid<=1||typeof message.token!=='string')throw Error('Invalid trusted launch identity');
  owned.set(message.pid,message.token);send({event:'registered'});
 }else if(message.type==='release'){
  if(owned.get(message.pid)!==message.token)throw Error('Owned launch identity mismatch');owned.delete(message.pid);send({event:'released'});
 }else if(message.type==='stop')await stop();
}catch(error){send({event:'error',message:String(error)});await stop();}});`;

const isDirectory = (path: string) => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** The exec result's merge fields from an overlay's report (absent ones left out). */
function mergeFields(r: OverlayReport | undefined): Partial<ExecResult> {
  if (!r) return {};
  return {
    ...(r.droppedCount ? { dropped: r.dropped, droppedCount: r.droppedCount } : {}),
    ...(r.conflictCount ? { conflicts: r.conflicts, conflictCount: r.conflictCount } : {}),
    ...(r.mergeError ? { mergeError: r.mergeError } : {}),
  };
}

function message(child: ChildProcess, event: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    // a worker that already exited never answers, and its `exit` will not fire again
    if (child.exitCode !== null || child.signalCode !== null) {
      reject(new SandboxRuntimeError("Immutable worker exited before private IPC readiness"));
      return;
    }
    const cleanup = () => {
      child.off("message", receive);
      child.off("exit", exit);
      child.off("error", error);
    };
    const receive = (m: unknown) => {
      const value = m as Record<string, unknown>;
      if (value.event === "error") {
        cleanup();
        reject(new SandboxRuntimeError(String(value.message)));
      } else if (value.event === event) {
        cleanup();
        resolve(value);
      }
    };
    const exit = () => {
      cleanup();
      reject(new SandboxRuntimeError("Immutable worker exited before private IPC readiness"));
    };
    const error = (e: Error) => {
      cleanup();
      reject(e);
    };
    child.on("message", receive);
    child.once("exit", exit);
    child.once("error", error);
  });
}

/** A separate process owns each immutable SRT manager; Full never enters that process. */
/**
 * The longest a private supervisor may take to end after its `stop` before it is killed. Its
 * `stop` kills the owned process groups at once; only the sandbox runtime's teardown follows.
 */
export const WORKER_STOP_GRACE_MS = 5000;

/**
 * Sends a private supervisor its `stop` and waits for it to exit; one still alive after `graceMs`
 * is killed. The sandbox runtime's teardown can wait forever: its proxy server's close waits for a
 * tunnelled connection whose remote never closes its half (a long poll behind a killed client).
 * A background task's operation, and with it the machine's answer to its stop, ends only once its
 * supervisor exited, so an unbounded wait here left a stopped task running in every view.
 *
 * `ownedGroup` is the command's process group (its detached leader's pid, as the supervisor
 * reported it at launch). The supervisor's own `stop` kills it first; when the supervisor is
 * killed late it may not have got that far (its owned-group walk still running, or refused), so
 * the group is killed here too: nothing it owned outlives it unsupervised.
 */
export async function stopWorker(
  worker: ChildProcess,
  onDiagnostic?: (text: string) => void,
  graceMs = WORKER_STOP_GRACE_MS,
  ownedGroup?: number,
): Promise<void> {
  const exited = () => worker.exitCode !== null || worker.signalCode !== null;
  // the worker may exit between the check and the send: never wait for an exit already seen
  const ended = new Promise<void>((r) => {
    if (exited()) r();
    else worker.once("exit", () => r());
  });
  if (worker.connected) worker.send({ type: "stop" }, () => {});
  let timer: NodeJS.Timeout | undefined;
  const late = await Promise.race([
    ended.then(() => false),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(true), graceMs);
    }),
  ]);
  clearTimeout(timer);
  if (!late) return;
  let group = "";
  if (ownedGroup !== undefined && Number.isSafeInteger(ownedGroup) && ownedGroup > 1) {
    try {
      process.kill(-ownedGroup, "SIGKILL");
      group = "; its command's process group was killed too";
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") group = `; killing its command's process group failed (${code})`;
    }
  }
  onDiagnostic?.(
    `The operation's supervisor did not end within ${Math.ceil(graceMs / 1000)} s of its stop; killed${group}`,
  );
  if (!exited()) worker.kill("SIGKILL");
  await ended;
}
/**
 * A spare operation worker: a fresh worker process that has imported the sealed sandbox runtime
 * (and checked its patches) and nothing else. It holds no configuration, no proxy, no command and
 * no rules; the next sandboxed command of the same runtime takes it and initializes the sandbox
 * with its own rules, exactly as a worker forked for it would. One worker still serves one command
 * and then ends, so nothing of a command (its rules, network grants, proxy or processes) carries
 * over to the next: only the process start and the runtime's import move off the command's path.
 */
interface SpareWorker {
  key: string;
  child: ChildProcess;
  loaded: Promise<boolean>;
  timer: NodeJS.Timeout;
}

/** How long an unused spare worker waits for a command before it ends. */
export const SPARE_WORKER_IDLE_MS = 120_000;
/**
 * How long a command waits for a spare worker still importing the runtime before it forks its
 * own: a fresh worker would take about as long.
 */
export const SPARE_LOAD_WAIT_MS = 1_000;

let spare: SpareWorker | undefined;
/** A spare worker being started: a command arriving meanwhile waits for it rather than racing it. */
let warming: Promise<void> | undefined;
/** Moved by every discard: a spare whose start began before it is never kept. */
let spareEpoch = 0;

const workerEnv = () => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
});

function forkWorker(source: string, cwd: string | undefined): ChildProcess {
  return fork(source, [], {
    ...(cwd ? { cwd } : {}),
    execArgv: [],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: workerEnv(),
  });
}

/**
 * Test seam: once any spare start has settled, whether a spare is kept (undefined: none) and
 * whether it loaded the runtime.
 */
export async function spareWorkerLoaded(): Promise<boolean | undefined> {
  await warming;
  return spare ? spare.loaded : undefined;
}

/**
 * Ends the spare worker, if any, and any spare still starting (a superseded backend, a test's
 * clean-up). The end is decided at once; the returned promise settles once a start that was in
 * flight has stopped touching the state directory (it may still be staging the worker's source
 * there), so a caller that removes the directory awaits it first.
 */
export function discardSpareWorker(): Promise<void> {
  spareEpoch++;
  const s = spare;
  spare = undefined;
  if (s) {
    clearTimeout(s.timer);
    if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill("SIGKILL");
  }
  // a start in flight keeps nothing now: it checks the epoch after every step (startSpareWorker)
  return warming ?? Promise.resolve();
}

/**
 * The spare worker for `key` once it has loaded the runtime, or undefined (none, another key, or
 * one that failed or ended): a spare is taken once, whatever the answer.
 */
async function takeSpareWorker(
  key: string,
  signal: AbortSignal,
): Promise<ChildProcess | undefined> {
  // a spare still starting or loading is waited for briefly (and never past an abort); one that
  // is not ready by then is ended and the command forks its own
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const bound = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), SPARE_LOAD_WAIT_MS);
    onAbort = () => r(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    if (warming) await Promise.race([warming, bound]);
    const s = spare;
    if (!s || signal.aborted) return undefined;
    spare = undefined;
    clearTimeout(s.timer);
    const ok = s.key === key && (await Promise.race([s.loaded, bound]));
    if (ok && !signal.aborted && workerAlive(s.child)) return s.child;
    if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill("SIGKILL");
    return undefined;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

const workerAlive = (child: ChildProcess) =>
  child.connected && child.exitCode === null && child.signalCode === null;

/**
 * Starts a spare worker for the sealed runtime `runtimeHash` (best effort, never throws): the
 * runtime is acquired (so a runtime that changed since its verification is refused here too) and
 * released once the worker imported it, as a command's own worker does.
 */
function warmSpareWorker(
  runtimeHash: string | undefined,
  stateDir: string,
  cwd: string | undefined,
  wanted: () => boolean,
): void {
  if (spare || warming || !wanted()) return;
  warming = startSpareWorker(runtimeHash, stateDir, cwd, wanted).finally(() => {
    warming = undefined;
  });
}

async function startSpareWorker(
  runtimeHash: string | undefined,
  stateDir: string,
  cwd: string | undefined,
  wanted: () => boolean,
): Promise<void> {
  // a discard or the backend's dispose during any step below ends the start: nothing is forked
  // after it, and nothing is kept
  const epoch = spareEpoch;
  const live = () => epoch === spareEpoch && wanted();
  let sealed: SealedRuntime | undefined;
  try {
    sealed = await acquireSealedRuntime(runtimeHash);
    if (!live()) return;
    const source = await stagePrivateSource(stateDir, "mac-worker.mjs", WORKER);
    if (!live()) return;
    const key = spareKey(source, sealed.entry, cwd);
    const child = forkWorker(source, cwd);
    child.on("error", () => {});
    const held = sealed;
    const loaded = message(child, "loaded").then(
      () => true,
      () => false,
    );
    void loaded.finally(() => held.release());
    sealed = undefined;
    child.send({ type: "load", runtime: held.entry }, () => {});
    const timer = setTimeout(() => {
      if (spare?.child === child) void discardSpareWorker();
    }, SPARE_WORKER_IDLE_MS);
    timer.unref();
    // an idle spare never keeps this program alive
    child.unref();
    (child as unknown as { channel?: { unref(): void } }).channel?.unref();
    child.once("exit", () => {
      if (spare?.child === child) {
        clearTimeout(spare.timer);
        spare = undefined;
      }
    });
    // forked and recorded in one step (no await since the last check): a later discard ends it
    spare = { key, child, loaded, timer };
  } catch {
    // no spare: the next command forks its own worker
  } finally {
    sealed?.release();
  }
}

/** What a spare worker must match to serve a command: its source, runtime and directory. */
const spareKey = (source: string, runtime: string, cwd: string | undefined) =>
  JSON.stringify([source, runtime, cwd ?? null]);

function workerCutoff(grant: InstalledDeadline) {
  // hrtime uses a machine-wide monotonic origin shared by both processes.
  const mono = Number(process.hrtime.bigint()) / 1e6;
  const wall = Date.now();
  const { lineageId, revision, expiresAt } = grant.deadline;
  return { mono, wall, ms: remaining(grant), lineageId, revision, expiresAt };
}
export async function startMacOperationWorker(
  request: MacWorkerRequest,
  signal: AbortSignal,
): Promise<MacWorkerHandle> {
  signal.throwIfAborted();
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw new SandboxRuntimeError("Operation workers are unavailable on this platform");
  if (
    process.platform === "linux" &&
    request.rules.outsideSandbox !== true &&
    !(Number.isSafeInteger(request.linuxNetnsPid) && (request.linuxNetnsPid as number) > 1)
  )
    throw new SandboxRuntimeError(
      "A sandboxed command on Linux needs the connection's network namespace",
    );
  let readyResolve!: () => void;
  let readyReject!: (e: unknown) => void;
  const ready = new Promise<void>((a, b) => {
    readyResolve = a;
    readyReject = b;
  });
  void ready.catch(() => {});
  let runtime: ChildProcess | undefined;
  let cancelled = false;
  let finished = false;
  let cancellationFailure: unknown;
  let registered: TrustedLaunchIdentity | undefined;
  let execStarted = false;
  let commandReleased = false;
  let execCompleted = false;
  // the command's leader was seen to end (its process-exit or its completion): its process group
  // may be empty and its pgid free for reuse from then on
  let commandClosed = false;
  let cancellation: Promise<void> | undefined;
  const controller = new AbortController();
  const cancelExec = (graceMs: number) => {
    const worker = runtime;
    if (!worker?.connected) return;
    cancellationFailure = undefined;
    cancellation = message(worker, "cancelled")
      .then((result) => {
        if (result.ok !== true) throw new Error(String(result.message));
      })
      .catch((error) => {
        cancellationFailure = error;
        throw error;
      });
    void cancellation.catch(() => {});
    worker.send({ type: "cancel", graceMs });
  };
  const abort = () => {
    if (finished || cancelled) return;
    cancelled = true;
    controller.abort(signal.reason);
    if (execStarted && runtime?.connected) cancelExec(0);
    else if (runtime) runtime.kill("SIGTERM");
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  let sealed: SealedRuntime | undefined;
  // the places a sandboxed command may write, for the clean-up after it ended
  let writable: readonly string[] = [];
  const full = request.rules.outsideSandbox === true;
  // Linux: the command's write roots as overlays, merged when it ends
  let overlay: CommandOverlay | undefined;
  let overlayReport: OverlayReport | undefined;
  // the command's phase timings (debug and the command log), kept with its result
  const clock = phaseClock();
  let outcome: ExecResult | undefined;
  // a sandboxed command leaves a spare worker for the next one once it ended
  let spareFor: { cwd: string | undefined } | undefined;
  const completion = (async (): Promise<ExecResult> => {
    try {
      // Sandboxed workers import only the sealed private copy of the verified runtime closure.
      // Anything else is refused before spawning.
      if (!full) sealed = await acquireSealedRuntime(request.runtimeHash);
      const runtimeEntry = sealed?.entry ?? "";
      // sandboxed JVMs load the staged agent, named explicitly so the runtime never looks for a
      // global install of it
      const javaAgent = sealed?.stagedFile(JAVA_PROXY_AGENT_JAR);
      // Version managers (asdf, nvm, pyenv, ...) keep their data under the real home while HOME is
      // the device's sandbox home: this trusted process has the real home and the device's own
      // environment (the forked worker runs with a reduced one), so it passes their variables on.
      const toolHomes = !full
        ? restrictedToolHomes(
            request.toolHome?.home ?? homedir(),
            request.toolHome?.env ?? process.env,
            request.fixed.denyRead,
          )
        : undefined;
      const sandboxHome =
        !full && request.sandboxHome
          ? prepareSandboxHome(
              request.sandboxHome,
              request.fixed.denyRead,
              toolHomes && {
                home: request.toolHome?.home ?? homedir(),
                readFiles: toolHomes.readFiles,
              },
            )
          : undefined;
      // The connection's temporary directory (TMPDIR, TMP, TEMP), kept across its commands: the
      // runtime's default (`/tmp/claude`) is shared by every connection, so it is denied.
      const tmp = full
        ? undefined
        : (request.service?.tmpDir ??
          request.tempDir ??
          (await privateTempParent(
            macUserTempDir() ?? (await realpath(tmpdir())),
            request.deviceId,
            request.fixed.denyRead,
          )));
      const source = await stagePrivateSource(request.stateDir, "mac-worker.mjs", WORKER);
      // Linux: the runtime adds write denies for the files of its working directory; an empty
      // private one names nothing a command could write
      const cwd = process.platform === "linux" ? join(request.stateDir, "worker-cwd") : undefined;
      if (cwd) await mkdir(cwd, { recursive: true, mode: 0o700 });
      // a sandboxed command takes the spare worker that already imported this runtime, if any
      let reused =
        !full && sealed
          ? await takeSpareWorker(spareKey(source, sealed.entry, cwd), controller.signal)
          : undefined;
      controller.signal.throwIfAborted();
      if (reused) {
        reused.ref();
        (reused as unknown as { channel?: { ref(): void } }).channel?.ref();
        clock.timings.reused = true;
      }
      clock.mark("prepare");
      runtime = reused ?? forkWorker(source, cwd);
      // A send to a worker that has just exited fails asynchronously (EPIPE, a closed channel) as
      // an `error` event; without a listener it would take the whole device program down with
      // every other operation. The operation itself learns of the exit from `exit`.
      runtime.on("error", (error) =>
        request.onDiagnostic?.(`Operation worker channel: ${error.message}`),
      );
      let config: ReturnType<typeof runtimeConfig> | undefined;
      if (!full) {
        config = runtimeConfig(request.rules, request.fixed, {
          tempDir: tmp as string,
          ...(sandboxHome ? { sandboxHome } : {}),
          ...(request.service ? { serviceWrite: request.service.writeRoots } : {}),
        });
        if (request.service) {
          // a service listens on its own socket, inside its state directory, and may register
          // and look up Chromium's own Mach services, which the full browser needs to start
          config.network.allowUnixSockets = [...request.service.unixSockets];
          Object.assign(config.network, macServiceMachRules(config.network));
        }
        if (javaAgent) Object.assign(config, { javaAgentJarPath: javaAgent });
        writable = [...(config.filesystem.allowWrite ?? [])].filter(
          (p): p is string => typeof p === "string",
        );
        if (process.platform === "linux") {
          // The runtime runs its staged helpers inside the sandbox by their path in the staged
          // copy, which lies in the connection directory every command is denied: the seccomp
          // helper (every command starts through it; hidden, each one exited 127) and the JVM
          // proxy agent. Exactly those files are readable again; they are read only, owned by
          // this program and public code.
          const seccomp = sealed?.stagedFile(`vendor/seccomp/${process.arch}/apply-seccomp`);
          const helpers = [seccomp, javaAgent].filter((p): p is string => p !== undefined);
          if (helpers.length > 0)
            Object.assign(config.filesystem, {
              allowRead: [
                ...((config.filesystem as { allowRead?: string[] }).allowRead ?? []),
                ...helpers,
              ],
            });
          // join the connection's namespace instead of one per command (shared loopback), through
          // the nsenter and bubblewrap this process resolved once
          const bins = linuxBinaries();
          Object.assign(config.network, {
            linuxNetworkNamespacePid: request.linuxNetnsPid,
            ...(bins.nsenter ? { linuxNsenterPath: bins.nsenter } : {}),
          });
          if (bins.bwrap) Object.assign(config, { bwrapPath: bins.bwrap });
          if (bins.socat) Object.assign(config, { socatPath: bins.socat });
          // a command's write roots are overlays the device vets before merging (a service writes
          // only its own directories, directly)
          // (a root that does not exist is not writable at all: the runtime leaves it out)
          const roots = request.service
            ? []
            : effectiveWriteRoots(request.rules, request.fixed).roots.filter(isDirectory);
          if (roots.length > 0) {
            if (!request.overlayDir)
              throw new SandboxRuntimeError(
                "A sandboxed command on Linux needs the connection's overlay directory",
              );
            overlay = await CommandOverlay.create({
              overlayDir: request.overlayDir,
              // run from a private staged file: never an inline argument of the command line
              mounterPath: await stagePrivateSource(
                request.stateDir,
                "overlay-mounter.py",
                OVERLAY_MOUNTER,
              ),
              roots,
              fixed: request.fixed,
              writable,
              unvetted: [...(tmp ? [tmp] : []), ...(sandboxHome ? [sandboxHome] : [])],
              ...(request.pythonPath ? { pythonPath: request.pythonPath } : {}),
              ...(request.onDiagnostic ? { onDiagnostic: request.onDiagnostic } : {}),
              ...(request.overlaySeams ? { seams: request.overlaySeams } : {}),
              ...(request.caseFolding ? { caseFolding: request.caseFolding } : {}),
            });
            // the device mounts the overlays (bwrap only binds them), so bwrap 0.9 works
            Object.assign(config.filesystem, {
              linuxOverlays: overlay.mounts,
              linuxOverlayLauncher: overlay.launcher,
            });
          }
          // a mount before any beneath it (an overlay root may hold the temporary directory)
          config.filesystem.allowWrite.sort(
            (a, b) =>
              (typeof a === "string" ? a : a.path).length -
              (typeof b === "string" ? b : b.path).length,
          );
          // no placeholder: only what exists is denied, nothing inside an overlay root
          config.filesystem.denyWrite = linuxDenyWrite(config.filesystem.denyWrite, roots);
          if (request.service) {
            // a service listens on its own unix socket (seccomp off for it), with the host's
            // sockets masked; an agent command keeps unix sockets closed
            config.network.allowAllUnixSockets = true;
            config.filesystem.denyRead.push(
              ...linuxHostSocketMasks({
                env: process.env,
                home: request.fixed.home,
                own: [request.service.tmpDir, ...request.service.writeRoots],
              }),
            );
            config.filesystem.denyWrite = linuxServiceDenyWrite(
              config.filesystem.denyWrite,
              [request.service.tmpDir, ...request.service.writeRoots],
              config.filesystem.allowWrite.map((p) => (typeof p === "string" ? p : p.path)),
            );
          }
        }
      }
      const init = {
        type: "init",
        full,
        runtime: runtimeEntry,
        config,
        askAll: askAllFor(request.rules),
        privateHosts: privateHostSpec(request.rules.privateHosts),
      };
      // a failed send (a closed channel) fails the init at once instead of waiting for an answer
      const initialize = (worker: ChildProcess) => {
        const ready = message(worker, "ready");
        const sent = new Promise<never>((_, reject) =>
          worker.send(init, (e) => {
            if (e) reject(e);
          }),
        );
        void ready.catch(() => {});
        void sent.catch(() => {});
        return Promise.race([ready, sent]);
      };
      // a spare that ended after its take (before or during this command's init): the command
      // forks its own; nothing of it ran there (a spare that is alive and refused the init fails
      // the command)
      const replaceDeadSpare = () => {
        controller.signal.throwIfAborted();
        reused = undefined;
        delete clock.timings.reused;
        const fresh = forkWorker(source, cwd);
        fresh.on("error", (e) => request.onDiagnostic?.(`Operation worker channel: ${e.message}`));
        runtime = fresh;
        return fresh;
      };
      if (reused && !workerAlive(runtime)) replaceDeadSpare();
      let initializedInfo: Record<string, unknown>;
      try {
        initializedInfo = await initialize(runtime);
      } catch (error) {
        if (!reused || workerAlive(runtime)) throw error;
        initializedInfo = await initialize(replaceDeadSpare());
      }
      // only a worker that initialized leaves a spare behind (no churn on failing launches)
      if (!full) spareFor = { cwd };
      clock.mark("worker");
      const workerTimes = (initializedInfo.t ?? {}) as Record<string, number>;
      clock.set("import", Number(workerTimes.import));
      clock.set("initialize", Number(workerTimes.initialize));
      // the worker has imported the runtime: the copy may be pruned from now on
      sealed?.release();
      await request.onRuntimeReady?.({
        pid: runtime.pid as number,
        proxyUrl: String(initializedInfo.proxyUrl),
      });
      controller.signal.throwIfAborted();
      const args = request.args;
      for (const [key, value] of Object.entries(args.env ?? {})) {
        if (!ENV_NAME_RE.test(key)) throw new Error("Invalid environment variable name");
        if (value.includes("\0")) throw new Error("Invalid environment variable value");
      }
      const outerEnv = sandboxEnv({
        ...toolHomes?.env,
        PATH: process.env.PATH,
        LANG: process.env.LANG,
        ...(sandboxHome ? sandboxHomeEnv(sandboxHome) : { HOME: args.cwd ?? "/" }),
        ...(tmp ? { TMPDIR: tmp } : {}),
      });
      const exports = Object.entries(args.env ?? {})
        .map(([key, value]) => `export ${key}=${shellQuote(value)}`)
        .join("; ");
      // inside the sandbox: loopback-only NO_PROXY, HOST and TMPDIR after the runtime's own, then
      // the call's environment (a NO_PROXY or HOST it sets still applies)
      const inner = `${full ? "" : sandboxShellPrefix(tmp)}${!full && exports ? `${exports}; ` : ""}exec /bin/bash -c ${shellQuote(args.command)}${request.managedOutput ? " 2>&1" : ""}`;
      const worker = runtime;
      const wrapped = message(worker, "wrapped");
      worker.send({ type: "wrap", script: inner });
      const wrappedInfo = await wrapped;
      const script = String(wrappedInfo.script);
      clock.mark("wrap");
      await request.beforeLaunch();
      controller.signal.throwIfAborted();
      const cap = new OutputCap(args.maxOutputBytes);
      const launched = message(worker, "launched");
      const started = message(worker, "started");
      void started.catch(() => {});
      const completed = message(worker, "completed").then(async (result) => {
        if (process.platform === "darwin" && commandReleased) {
          if (!registered) throw Error("Missing Darwin launch identity");
          await verifyMacCompletion(registered, result.forced === true);
        }
        return result;
      });
      void launched.catch(() => {});
      void completed.catch(() => {});
      let outputPending: Promise<void> | undefined;
      let outputFault: unknown;
      let launchedAt: number | undefined;
      let firstOutput: number | undefined;
      const onOutput = (message: unknown) => {
        const item = message as {
          event: string;
          stream: "stdout" | "stderr";
          data: string;
          seq: number;
          text: string;
          frameBytes: number;
          bufferedBytes: number;
          producerLimit: number;
          pids: number[];
          complete: boolean;
        };
        if (item.event === "tracked" && registered) {
          registered.tracked = [...new Set([...(registered.tracked ?? []), ...item.pids])];
          if (!item.complete) registered.incompleteTree = true;
          request.onTreeObserved?.();
          return;
        }
        if (item.event === "output-flow") {
          request.onOutputFlow?.(item);
          return;
        }
        if (item.event === "cancelled" || item.event === "process-exit") {
          if (item.event === "process-exit") {
            commandClosed = true;
            if (launchedAt !== undefined) clock.set("run", performance.now() - launchedAt);
          }
          request.onControl?.(item.event);
          return;
        }
        if (item.event === "diagnostic") {
          request.onDiagnostic?.(item.text);
          return;
        }
        if (item.event !== "output") return;
        if (launchedAt !== undefined && firstOutput === undefined) {
          firstOutput = performance.now() - launchedAt;
          clock.set("firstOutput", firstOutput);
        }
        const bytes = Buffer.from(item.data, "base64");
        if (!request.managedOutput) {
          cap.push(item.stream, bytes);
          if (request.onOutput) {
            outputPending = (outputPending ?? Promise.resolve())
              .then(() => {
                if (!outputFault) return request.onOutput?.(bytes, item.stream);
              })
              .catch((error) => {
                outputFault = error ?? Error("Command output collection failed");
                abort();
              });
          }
          return;
        }
        const ack = (ok: boolean) => {
          if (worker.connected) worker.send({ type: "output-ack", seq: item.seq, ok });
        };
        if (outputPending || bytes.length > 65536 || outputFault) {
          outputFault = Error("Managed output credit violation");
          ack(false);
          return;
        }
        cap.push("stdout", bytes);
        outputPending = Promise.resolve()
          .then(() => request.onOutput?.(bytes, "stdout"))
          .then(
            () => ack(true),
            (error) => {
              outputFault = error;
              ack(false);
            },
          )
          .finally(() => {
            outputPending = undefined;
          });
      };
      worker.on("message", onOutput);
      execStarted = true;
      // what changes on the machine from now on is not the command's; a background command's
      // writes reach the machine while it runs
      overlay?.start();
      if (request.background || request.managedOutput) overlay?.startPeriodic();
      worker.send({
        type: "prepare",
        ...(request.outsideBinding && {
          withdrawal: {
            binding: request.outsideBinding,
            file: join(request.stateDir, "ceiling.json"),
          },
        }),
        ...(request.grant && { cutoff: workerCutoff(request.grant) }),
        linuxReceiptPrefix: request.linuxReceiptPrefix,
        script,
        cwd: args.cwd,
        env: full ? escalatedEnvironment(process.env, undefined) : outerEnv,
        timeoutMs: args.timeoutMs,
        managed: request.managedOutput !== undefined,
      });
      try {
        const identity = await launched;
        clock.mark("launch");
        launchedAt = performance.now();
        registered = {
          pid: Number(identity.pid),
          token: String(identity.token),
          ...(identity.session
            ? { session: identity.session as NonNullable<TrustedLaunchIdentity["session"]> }
            : {}),
          // the worker's own clock reading next to its spawn (the same machine's wall clock)
          ...(Number.isSafeInteger(identity.launchedAtMs)
            ? { launchedAtMs: Number(identity.launchedAtMs) }
            : {}),
        };
        // The supervisor commits this identity before a command can run. The worker
        // cannot turn a delayed prepare message into a command on its own.
        await request.onLaunch(registered);
        controller.signal.throwIfAborted();
        if (request.beforeExecuteSend) await request.beforeExecuteSend();
        commandReleased = true;
        worker.send({
          type: "execute",
          token: registered.token,
          extraEnv: full ? (args.env ?? {}) : {},
        });
        // A prepare response only identifies the gate. The command shell itself
        // confirms release on a separate pipe before evaluating the command.
        const confirmation = await Promise.race([started, completed.then(() => undefined)]);
        if (confirmation?.token !== registered.token) {
          if (!confirmation) execCompleted = true;
          throw new SandboxRuntimeError("Command start was not confirmed before the gate closed");
        }
        readyResolve();
        const result = await completed;
        clock.skip();
        commandClosed = true;
        await outputPending;
        execCompleted = true;
        if (outputFault || result.outputFailed)
          throw outputFault ?? Error("Managed output stream failed");
        // the private hosts the operation's proxy refused (asks) and admitted (privateAccess)
        const network = full ? undefined : networkReport(result.network);
        // the command and everything it started are gone: its writes are merged
        overlayReport = await overlay?.finish();
        if (overlay) clock.mark("merge");
        outcome = {
          exitCode: result.killed || result.timedOut ? null : (result.code as number | null),
          stdout: cap.text("stdout"),
          stderr: cap.text("stderr"),
          truncated: cap.truncated,
          timedOut: result.timedOut === true,
          ...(network ? { network } : {}),
          ...mergeFields(overlayReport),
        };
        clock.skip();
        return outcome;
      } finally {
        worker.off("message", onOutput);
      }
    } catch (e) {
      readyReject(e);
      throw e;
    } finally {
      finished = true;
      sealed?.release();
      signal.removeEventListener("abort", abort);
      if (runtime) {
        const worker = runtime;
        const exited = () => worker.exitCode !== null || worker.signalCode !== null;
        if (worker.connected) {
          if (registered && execCompleted) {
            const released = message(worker, "released");
            worker.send({ type: "release", ...registered }, () => {});
            // a worker that exits before answering has released nothing more to release
            await released.catch(() => undefined);
          }
          // the command's group is killed on the late path only while it may still hold
          // processes: once its leader ended, the supervisor's exit handler signalled the group
          // and the pgid may already name another process's group
          await stopWorker(
            worker,
            request.onDiagnostic,
            WORKER_STOP_GRACE_MS,
            commandClosed || registered?.session ? undefined : registered?.pid,
          );
        } else if (!exited()) worker.kill("SIGTERM");
      }
      // a command that failed or was stopped on the way: what it wrote is still merged
      if (overlay) {
        if (execStarted) await overlay.finish();
        await overlay.dispose();
      }
      // the sandbox keeps git from removing `.git/sequencer`: once the command is gone, the
      // trusted process removes it where empty
      if (!full && execStarted)
        await emptyGitSequencers(writable).catch((error) =>
          request.onDiagnostic?.(`Removing empty git sequencer directories: ${error}`),
        );
      if (outcome) {
        clock.mark("teardown");
        attachExecTimings(outcome, clock.finish());
      }
      if (spareFor)
        warmSpareWorker(
          request.runtimeHash,
          request.stateDir,
          spareFor.cwd,
          request.spareWorker ?? (() => true),
        );
    }
  })();
  void completion.catch(() => {});
  const cancelAttempt = createCancellationAttempt(async (graceMs) => {
    // A collector can still own a failed worker after its IPC has closed. Retry
    // against the saved tree rather than accepting the previous stream close.
    if (
      process.platform === "darwin" &&
      commandReleased &&
      !execCompleted &&
      finished &&
      registered &&
      commandClosed
    ) {
      await verifyMacCompletion(registered, false);
      return;
    }
    if (!execCompleted && ((execStarted && !runtime?.connected) || (commandReleased && finished)))
      throw new Error("Private supervisor lost; owned cancellation remains pending");
    if (finished) return;
    cancellationFailure = undefined;
    if (execStarted) {
      cancelled = true;
      controller.abort("Owned cancellation");
      cancelExec(graceMs);
    } else {
      cancelled = false;
      abort();
    }
    await cancellation;
    if (cancellationFailure) throw cancellationFailure;
    await completion.catch(() => {});
    // A cancel response only confirms signal dispatch. A lost IPC channel
    // before completion still requires independent proof of session exit.
    if (commandReleased && !execCompleted)
      throw new Error("Private supervisor lost; owned cancellation remains pending");
  });
  return {
    ready,
    completion,
    cancel: async (_reason, graceMs = 0) => cancelAttempt(graceMs),
    async refreshDeadline(grant) {
      if (!runtime?.connected || !commandReleased || finished || cancelled)
        throw Error("Worker unavailable");
      const cutoff = workerCutoff(grant);
      const ack = message(runtime, "refreshed-" + cutoff.revision);
      runtime.send({ type: "refresh-deadline", cutoff });
      await ack;
    },
  };
}
