import type { Target } from "./proof-hooks.ts";

// A second, exact transform for the dedicated A role only. Every hook
// observes the same callback or promise used by the withdrawal control.
export function instrumentDestroy(target: Target, source: string) {
  let code = source;
  function replace(anchor: string, value: string) {
    const parts = code.split(anchor);
    if (parts.length !== 2) throw Error("Unexpected local observation anchor");
    code = parts.join(value);
  }
  function after(anchor: string, value: string) {
    replace(anchor, `${anchor} ${value}`);
  }
  function before(anchor: string, value: string) {
    replace(anchor, `${value} ${anchor}`);
  }
  switch (target) {
    case "role.mjs":
      before(
        "await __proof.open(arg.traceRole,config.db.url,arg.injection);",
        'if(arg.traceRole!=="A"||arg.injection!=="withdrawal")throw Error("Wrong local selection");__proof.onConfirmed=(...args)=>__local.confirm(...args);',
      );
      replace(
        'process.stdout.write("PS6 "+frame+',
        'process.stdout.write("PS6 "+__local.frame(frame)+',
      );
      break;
    case "extensions/deployment-profile.js":
      after("__proof.profile(this);", "__local.profile(this);");
      break;
    case "extensions/storage-cleanup-policy.js":
      replace(
        "__proof.intent(new CleanupReservation",
        "__proof.intent(__local.reserve(new CleanupReservation",
      );
      replace("true), revalidate),{epoch:b.epoch", "true), revalidate),b),{epoch:b.epoch");
      break;
    case "extensions/isolated/multipart-owner.js":
      after("__proof.bind(this.guard);", "__local.bind(this,__proof.entry(this.guard));");
      after("__proof.bound(this.guard);", "__local.bound(this);");
      after("__proof.cancel(this.guard,at);", "__local.cancel(this.guard,at);");
      before("const outcome = !this.dispatched", "__local.select(this);");
      before("__proof.outcome(guard,outcome);", "__local.outcome(this,outcome);");
      break;
    case "extensions/isolated/cleanup-guard.js":
      replace(
        '__proof.run(this,"revalidate",()=>this.reservation.revalidate())',
        '__proof.run(this,"revalidate",()=>__local.invoke(this,__proof.operation(),()=>this.reservation.revalidate()))',
      );
      replace(
        'if(method==="DELETE"&&!this.signal.aborted)__proof.step(this,"revalidate","error");',
        'if(method==="DELETE"&&!this.signal.aborted){const at=performance.now();__local.consume(this,__proof.entry(this)?.ops.revalidate,error,at);__proof.step(this,"revalidate","error",at);}',
      );
      replace(
        "__proof.settle(this);",
        "{const at=performance.now();__local.settle(this,at);__proof.settle(this,at);}",
      );
      break;
    case "extensions/storage-cleanup-consent.js":
      replace(
        'p.credential_generation !== original.credential_generation))){__proof.edge("denied");throw new CleanupFenceError();}',
        'p.credential_generation !== original.credential_generation))){const at=performance.now();const error=new CleanupFenceError();__local.deny(__proof.operation(),p,expected,error,at);__proof.edge("denied",at);throw error;}',
      );
      replace(
        "const current = await this.capture({ ...expected, original: p });",
        "let current;try{current=await this.capture({ ...expected, original: p });}catch(error){__local.propagate(__proof.operation(),error);throw error;}",
      );
      break;
    case "net/multipart-exchange.js":
      after("this.socket = socket;", "__local.dial(this,socket);");
      before('req.once("error", reject);', "if(!create)__local.request(this,req);");
      before(
        "void submit().catch((error) => {",
        "if(!create)__local.assign(this,req,assigned,submit,()=>submitted);",
      );
      before("await this.guard.before(method,", "if(!create)__local.before(this,submit);");
      replace(
        "req.destroy();",
        "if(create)req.destroy();else __local.destroy(this,req,submit,error,()=>req.destroy());",
      );
      after("disconnect = () => {", "__local.disconnect(this);");
      after("    close() {", "__local.close(this);");
      replace(
        "this.disconnect();\n        return this.disconnected;",
        "{__local.getter(this);this.disconnect();} __local.got(this,this.disconnected); return this.disconnected;",
      );
      break;
  }
  return code;
}
