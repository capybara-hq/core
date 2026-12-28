import { LINUX_GUARDIAN } from "./linux-orphans.js";
import { OVERLAY_PYTHON } from "./linux-overlay.js";
import {
  createCancellationAttempt,
  escalatedEnvironment,
  JAVA_PROXY_AGENT_JAR,
  MAC_SERVICE_CHROMIUM_MACH_NAMES,
  macServiceMachRules,
  outsideWithdrawal,
} from "./operation-worker/helpers.js";
import { stopWorker, WORKER_STOP_GRACE_MS } from "./operation-worker/ipc.js";
import { runMacOperationWorker } from "./operation-worker/runner.js";
import {
  discardSpareWorker,
  SPARE_LOAD_WAIT_MS,
  SPARE_WORKER_IDLE_MS,
  spareWorkerLoaded,
} from "./operation-worker/spare.js";
import type {
  MacWorkerHandle,
  MacWorkerRequest,
  TrustedLaunchIdentity,
} from "./operation-worker/types.js";
import { PRIVATE_HOST_GUARD_SOURCE } from "./runtime-config.js";

export {
  createCancellationAttempt,
  discardSpareWorker,
  escalatedEnvironment,
  JAVA_PROXY_AGENT_JAR,
  MAC_SERVICE_CHROMIUM_MACH_NAMES,
  type MacWorkerHandle,
  type MacWorkerRequest,
  macServiceMachRules,
  outsideWithdrawal,
  SPARE_LOAD_WAIT_MS,
  SPARE_WORKER_IDLE_MS,
  spareWorkerLoaded,
  stopWorker,
  type TrustedLaunchIdentity,
  WORKER_STOP_GRACE_MS,
};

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
let withdrawal,terminal,deadlineSignal=false;
// Latch the first observation. A timer requests cancellation, but only a matching
// kill signal at exit proves it won the race with an already completed command.
function finishCommand(cause){
 if(terminal)return;
 terminal=cause;clearTimeout(timer);
 timeoutRequested=cause==='timeout';killed=cause==='cancelled';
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
  childClosed=new Promise(resolve=>child.once('close',async code=>{closed=true;clearTimeout(timer);clearTimeout(settleTimer);await outputDone;
   if(guarded&&(guardianEvidence.length!==66||guardianEvidence[64]!=='E'||!['!','S','T'].includes(guardianEvidence[65]))){send({event:'error',message:'Linux guardian did not confirm process-tree exit'});resolve();return;}
   const timedOut=deadlineWon();
   send({event:'completed',forced,code:guarded&&guardianEvidence[65]!=='!'?null:code,timedOut,killed,outputFailed,network:full?undefined:{asks:[...report.asks],privateAccess:[...report.privateAccess]}});resolve();}));
  child.once('exit',code=>{exited=true;finishCommand('exited');send({event:'process-exit',code,killed});try{signalOwned();}catch(error){send({event:'error',message:'Owned group cleanup pending: '+error.code});}settle();});
  if(message.managed){
    if(child.stdout.readableHighWaterMark>65536)throw Error('Unbounded managed producer buffer');
    outputDone=collect(child.stdout);let diagnosticBytes=0;child.stderr.on('data',bytes=>{diagnosticBytes+=bytes.length;if(diagnosticBytes<=65536)send({event:'diagnostic',text:bytes.toString()});});
  }else for(const stream of ['stdout','stderr'])child[stream].on('data',bytes=>{child[stream].pause();if(!process.connected){child[stream].resume();return;}process.send({event:'output',stream,data:bytes.toString('base64')},()=>child[stream].resume());});
  timer=setTimeout(()=>{finishCommand('timeout');try{signalOwned('SIGKILL',true);}catch(error){send({event:'error',message:'Owned timeout cancellation pending: '+error.code});}settle();},message.timeoutMs);
  withdrawal=message.withdrawal;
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
  permitted=true;
  child.stdio[3].end(Object.entries(message.extraEnv).map(([key,value])=>key+'='+value+'\\0').join('')+'\\0');
 }else if(message.type==='cancel'){
  finishCommand('cancelled');try{if(message.graceMs>0&&child){signalOwned('SIGTERM');const force=setTimeout(()=>{try{signalOwned();}catch(error){send({event:'error',message:'Owned graceful cancellation pending: '+error.code});}},message.graceMs);childClosed.finally(()=>clearTimeout(force));}else signalOwned();send({event:'cancelled',ok:true});}catch(error){send({event:'cancelled',ok:false,message:'Owned cancellation pending: '+error.code});}settle();
 }else if(message.type==='register'){
  if(!Number.isSafeInteger(message.pid)||message.pid<=1||typeof message.token!=='string')throw Error('Invalid trusted launch identity');
  owned.set(message.pid,message.token);send({event:'registered'});
 }else if(message.type==='release'){
  if(owned.get(message.pid)!==message.token)throw Error('Owned launch identity mismatch');owned.delete(message.pid);send({event:'released'});
 }else if(message.type==='stop')await stop();
}catch(error){send({event:'error',message:String(error)});await stop();}});`;

export function startMacOperationWorker(
  request: MacWorkerRequest,
  signal: AbortSignal,
): Promise<MacWorkerHandle> {
  return runMacOperationWorker(request, signal, WORKER);
}
