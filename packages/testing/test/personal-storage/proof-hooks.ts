// Exact anchors for the test role's tsc output. Each change must have one
// match. No file is rewritten and no extension process installs this loader.
export const targets = [
  "extensions/isolated/cleanup-guard.js",
  "extensions/isolated/multipart-owner.js",
  "extensions/storage-cleanup-policy.js",
  "extensions/storage-cleanup-consent.js",
  "extensions/deployment-profile.js",
  "net/multipart-exchange.js",
  "infra/database/transaction-host.js",
  "db/pool.js",
  "role.mjs",
] as const;
export type Target = (typeof targets)[number];

export function instrument(target: Target, source: string) {
  let code = source;
  function replace(anchor: string, value: string) {
    const parts = code.split(anchor);
    if (parts.length !== 2) throw Error("Unexpected observation anchor");
    code = parts.join(value);
  }
  function after(anchor: string, statement: string) {
    replace(anchor, `${anchor} ${statement}`);
  }
  function before(anchor: string, statement: string) {
    replace(anchor, `${statement} ${anchor}`);
  }
  switch (target) {
    case "role.mjs":
      after(
        "const config = KernelConfigSchema.parse(arg.config);",
        "await __proof.open(arg.traceRole,config.db.url,arg.injection);",
      );
      after(
        'admin = await login({ http: kernelAppHttp(app) }, "ps6-admin", arg);',
        'if(__proof.injection==="withdrawal")await __proof.authorize(await login({http:kernelAppHttp(app)},"ps6-admin",arg));',
      );
      before("const response = await admin({", "__proof.control?.arm();");
      before(
        "reply({ value: response.statusCode });",
        "if(response.statusCode===200)__proof.control?.revoked();else __proof.control?.fail();",
      );
      after("multipart.start(arg.hold);", "__proof.watch(arg.hold);");
      before(
        'if (op === "start")',
        `if(op==="holderReleased"&&__proof.injection==="initial"){reply({value:__proof.control.released});continue;}
 if(op==="proof"){
 const {frame,drain}=await __proof.final();
 process.stdout.write("PS6 "+frame+"\\nDRAIN "+drain+"\\n");
 continue;
 }
 if(op==="proofEnd"){process.stdout.write("PROOF-END\\n");break;}`,
      );
      break;
    case "extensions/deployment-profile.js":
      after("bindStorage(pin, generation, role, live) {", "__proof.profile(this);");
      break;
    case "extensions/isolated/multipart-owner.js":
      before('this.publish("reserved", performance.now());', "__proof.bind(this.guard);");
      after("this.bound = true;", "__proof.bound(this.guard);");
      before("this.guard.cancel();", "__proof.cancel(this.guard,at);");
      replace(
        "acknowledged = (await untilAborted(exchange.abort(), guard.signal)) === 204;",
        `{
 acknowledged = (await untilAborted(exchange.abort(), guard.signal)) === 204;
 __proof.step(guard,"reply","consumed");
 }`,
      );
      before("const releaseConfirmed = await this.release();", "__proof.outcome(guard,outcome);");
      before(
        'this.publish("terminal", at, {',
        `__proof.terminal(guard,at,{reason,releaseConfirmed,idBound:this.bound,claimed:guard.claimed,handedOff:this.handedOff,acknowledged,httpStatus});`,
      );
      break;
    case "extensions/isolated/cleanup-guard.js": {
      replace(
        'this.sub.events.addEventListener("lost", this.fail);',
        `this.sub.events.addEventListener("lost", this.fail); __proof.listen(this,this.sub.events);`,
      );
      after(
        'this.sub.events.removeEventListener("lost", this.fail);',
        "__proof.unlisten(this,this.sub.events);",
      );
      for (const suffix of ["left", "this.left()"])
        after(
          `this.expired = ${suffix} <= 0;`,
          '__proof.fail(this,this.expired?"budget_expired":"proof_expired");',
        );
      replace(
        "this.revision++;\n        if (this.cleanup)\n            this.refresh();",
        'this.revision++; if(this.cleanup)this.refresh("notification");',
      );
      replace("    refresh() {", '    refresh(trigger="read") {');
      replace(
        "this.periodic = setTimeout(() => this.refresh(), Math.max(1, fresh() - 50));",
        'this.periodic = setTimeout(() => this.refresh("periodic"), __proof.due(this,Math.max(1,fresh()-50)));',
      );
      replace(
        "if (version !== this.revision)\n                    continue;",
        'if (version !== this.revision){ __proof.step(this,"check","invalidated"); trigger="revision_retry";continue; }',
      );
      replace(
        "if (fresh() <= 0)\n                    throw new CleanupFenceError();",
        'if(fresh()<=0){__proof.fail(this,"proof_expired");throw new CleanupFenceError();}',
      );
      for (const [method, phase] of [
        ["check", "check"],
        ["claim", "claim"],
        ["revalidate", "revalidate"],
      ] as const) {
        const call = `this.reservation.${method}()`;
        const active = method === "revalidate" ? 'method==="DELETE"' : "true";
        const args = method === "check" ? ",trigger" : "";
        // Run the original promise on its original await. A rejection on abort
        // is not evidence that the database result reached the guard.
        replace(
          `await untilAborted(${call}, this.signal);`,
          `{
 try {await untilAborted(${active}?__proof.run(this,"${phase}",()=>${call}${args}):${call},this.signal);}
 catch(error){if(${active}&&!this.signal.aborted)__proof.step(this,"${phase}","error");throw error;}
 if(${active})__proof.step(this,"${phase}","consumed");
 }`,
        );
      }
      after("this.proof = fresh;", '__proof.step(this,"check","accepted");');
      before("await this.read();", '__proof.step(this,"revalidate","accepted");');
      code = instrumentClaim(code);
      after("async settle() {", "__proof.settle(this);");
      replace(
        "await Promise.race([this.reservation.finish(), deadline]);",
        `
 await Promise.race([__proof.run(this,"reservation_finish",()=>this.reservation.finish()),deadline]);
 __proof.step(this,"reservation_finish","consumed");`,
      );
      after(
        "if (budget() <= 0 || this.left() <= 0)\n                throw new CleanupFenceError();",
        '__proof.step(this,"reservation_finish","accepted");',
      );
      after("this.owners.remove(this, clean);", "__proof.removed(this,clean);");
      break;
    }
    case "extensions/storage-cleanup-policy.js": {
      // Only database authorization predicates can attest to a denial.
      // Local reservation lifecycle checks also call requireProof.
      for (const [start, end, count] of [
        ["async lockBeforeSettlement() {", "async deferForInstall(b, expectedEpoch) {", 5],
        ["async authority(b, incarnation) {", "async reserve(input, remainingMs, revalidate) {", 6],
        ["async verify(b, claim, create = false) {", "async finish(b) {", 3],
      ] as const) {
        const begin = code.indexOf(start),
          stop = code.indexOf(end);
        const span = code.slice(begin, stop);
        if (
          begin < 0 ||
          stop <= begin ||
          begin !== code.lastIndexOf(start) ||
          stop !== code.lastIndexOf(end) ||
          span.split("requireProof(").length !== count + 1
        )
          throw Error("Unexpected observation anchor");
        replace(span, span.replaceAll("requireProof(", "requireAuthority("));
      }
      before(
        "function requireProof(ok) {",
        'function requireAuthority(ok){if(!ok)__proof.edge("denied");requireProof(ok);}',
      );
      for (const claim of [false, true]) {
        const call = `await this.verify(${claim});`;
        replace(
          `${call}\n        requireProof(!this.closed);`,
          `${call} if(this.closed)__proof.edge("closed"); requireProof(!this.closed); __proof.edge("returned");`,
        );
      }
      after("await this.release();", '__proof.edge("returned");');
      const reservation =
        "new CleanupReservation((claim) => this.verify(b, claim), () => this.finish(b), b.alias, () => this.verify(b, false, true), revalidate)";
      replace(
        reservation,
        `__proof.intent(${reservation},{epoch:b.epoch,drain:()=>this.drain(b.epoch),
 present:async()=>Boolean(await this.kdb.db.selectFrom("extension_storage_cleanup_attempts")
 .select("operation").where("operation","=",b.operation).where("epoch","=",b.epoch).where("incarnation","=",b.incarnation).executeTakeFirst())})`,
      );
      replace(
        "await this.confirmLockedAttempt(b);\n    }\n    async finish(b)",
        'await this.confirmLockedAttempt(b); __proof.edge("bodyOk"); } async finish(b)',
      );
      after(
        '.where("incarnation", "=", b.incarnation)\n            .execute();',
        '__proof.edge("bodyOk");',
      );
      break;
    }
    case "extensions/storage-cleanup-consent.js":
      for (const predicate of [
        "p.credential_generation !== original.credential_generation)))",
        `expected.pin.integrity !== \`sha512-\${Buffer.from(p.sha512, "hex").toString("base64")}\`))`,
        "if (!snapshot.signingMatches)",
      ]) {
        const indent = predicate.startsWith("expected.") ? "            " : "                ";
        replace(
          `${predicate}\n${indent}throw new CleanupFenceError();`,
          `${predicate}{__proof.edge("denied");throw new CleanupFenceError();}`,
        );
      }
      replace(
        "return (await this.checkReplica(expected)).policy;",
        'const result=(await this.checkReplica(expected)).policy; __proof.edge("bodyOk"); return result;',
      );
      replace(
        "current.policy_digest !== p.policy_digest)\n                throw new CleanupFenceError();",
        'current.policy_digest !== p.policy_digest){ __proof.edge("denied"); throw new CleanupFenceError(); } __proof.edge("returned");',
      );
      break;
    case "infra/database/transaction-host.js":
      // Only the outer requires_new call owns the commit. Mandatory nested
      // methods run outside this builder branch.
      replace(
        "return fn();\n                });\n            });\n        }\n        finally",
        `return fn();
 }); });
 if(propagation==="requires_new")__proof.edge("committed");
 }catch(error){if(propagation==="requires_new")__proof.edge("error");throw error;}
 finally`,
      );
      break;
    case "db/pool.js":
      after('pool.on("acquire", traceCheckout);', "__proof.pool(pool);");
      break;
    case "net/multipart-exchange.js":
      before("this.disconnected = true;", "if(!this.disconnected)__proof.disconnect(this.guard);");
      after("req.end();", "if(!create)__proof.handoff(this.guard);");
      before(
        "resolve({ response, receivedAt: performance.now() });",
        "if(!create)__proof.reply(this.guard);",
      );
      break;
  }
  return code;
}

// The transaction and even the claim horizon may succeed while the
// preceding proof has expired. Only the final ready check accepts a claim.
export function instrumentClaim(source: string) {
  const anchor =
    "if (fresh() <= 0 || this.claimRevision !== this.revision)\n                throw new CleanupFenceError();\n        }\n        this.ready(method);";
  const parts = source.split(anchor);
  if (parts.length !== 2) throw Error("Unexpected observation anchor");
  return parts.join(`if (fresh() <= 0){__proof.fail(this,"claim_stale");throw new CleanupFenceError();}
 if(this.claimRevision!==this.revision){__proof.fail(this,"invalidated");throw new CleanupFenceError();}
 }
 this.ready(method);
 if(method==="DELETE")__proof.step(this,"claim","accepted");`);
}
