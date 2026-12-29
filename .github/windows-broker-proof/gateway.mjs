// Run on a Windows CI worker: node gateway.mjs <built OpenClaw root> before|after
// No global installation, shell commands, console input, or network credentials.
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync,
         realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [root, mode] = process.argv.slice(2);
assert.equal(process.platform, "win32", "requires Windows Node");
assert(root && ["before", "after"].includes(mode), "expected <built OpenClaw root> before|after");
const entry = resolve(root, "openclaw.mjs");
assert(existsSync(entry) && ["js","mjs"].some(ext => existsSync(resolve(root, "dist/entry."+ext))),
       "build the Gateway and its bundled runtime first");
const start = performance.now();
const report = (event, facts = {}) =>
  console.log(JSON.stringify({mode, event, ms: Math.round(performance.now()-start), ...facts}));
const home = realpathSync.native(mkdtempSync(join(tmpdir(), "oc203609-")));
const workspace = join(home, "ws");
const state = join(home, ".openclaw");
const plugin = join(home, "observer");
const hookLog = join(home, "hooks.txt");
const config = join(state, "openclaw.json");
const prompt = "probe-"+randomUUID();
const answer = "reply-"+randomUUID();
const address = "127.0.0.1";
const read = path => existsSync(path) ? readFileSync(path, "utf8") : "";
const json = (path, value) => writeFileSync(path, JSON.stringify(value), {flag:"wx"});
const events = () => read(hookLog).split(/\r?\n/).filter(Boolean);
const children = new Set();
const env = {};
for (const name of ["SystemRoot","SystemDrive","WinDir","ComSpec","Path","PathExt","ProgramFiles",
                     "ProgramFiles(x86)","ProgramData","OS","PROCESSOR_ARCHITECTURE","NUMBER_OF_PROCESSORS",
                     "USERNAME","COMPUTERNAME"]) {
  if (process.env[name]) env[name] = process.env[name];
}
Object.assign(env, {
  HOME:home, USERPROFILE:home, APPDATA:join(home,"Roaming"), LOCALAPPDATA:join(home,"Local"),
  TEMP:join(home,"tmp"), TMP:join(home,"tmp"), OPENCLAW_STATE_DIR:state, OPENCLAW_CONFIG_PATH:config,
  OPENCLAW_NO_AUTO_UPDATE:"1", OPENCLAW_DISABLE_BONJOUR:"1", OPENCLAW_SKIP_CRON:"1",
  OPENCLAW_SKIP_CHANNELS:"1", NO_COLOR:"1",
});

function launch(label, args, lifeline = false) {
  const file = join(home, label+".log");
  const out = openSync(file,"w");
  let child;
  try {
    child = spawn(process.execPath, [entry, ...args], {
      cwd:workspace, windowsHide:true, stdio:[lifeline ? "pipe" : "ignore",out,out],
      env:lifeline ? {...env, OPENCLAW_GATEWAY_HOST_LIFELINE:"stdin"} : env,
    });
  } finally { closeSync(out); }
  children.add(child);
  const result = {child, file, exited:false};
  child.on("error", err => { result.error = err.code; });
  child.stdin?.on("error", err => { result.error = err.code; });
  child.once("close", (code,signal) => {
    children.delete(child);
    Object.assign(result,{exited:true, code, signal});
    report(label+"-exit",{code,signal});
  });
  report(label+"-spawn",{pid:child.pid, stdin:lifeline ? "pipe" : "ignore"});
  return result;
}

async function until(check, milliseconds) {
  const limit = performance.now()+milliseconds;
  do {
    if (await check()) return true;
    await delay(200);
  } while (performance.now()<limit);
  return false;
}

async function listen(server) {
  await new Promise((ok,fail) => {
    server.once("error",fail);
    server.listen(0,address,ok);
  });
  return server.address().port;
}

let requests = 0, inputs = 0, written = 0;
const model = createServer((req,res)=>{
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    req.resume();
    res.writeHead(404).end();
    return;
  }
  let body = "";
  req.setEncoding("utf8");
  req.on("data",part => { body+=part; });
  req.on("end",()=>{
    requests++;
    if (body.includes(prompt)) inputs++;
    report("loopback-model",{requests,inputs,stdinBytes:written});
    const frame = (delta, finish_reason) => "data: "+JSON.stringify({
      id:"chatcmpl-203609", object:"chat.completion.chunk", created:Math.floor(Date.now()/1000),
      model:"smoke", choices:[{index:0,delta,finish_reason}],
    })+"\n\n";
    res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-store"});
    res.end(frame({role:"assistant",content:answer},null)+frame({},"stop")+"data: [DONE]\n\n");
  });
});

let gateway, turn;
try {
  for (const dir of [workspace,state,plugin,env.APPDATA,env.LOCALAPPDATA,env.TEMP]) {
    mkdirSync(dir,{recursive:true});
  }
  const modelPort = await listen(model);
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const id = "lifeline-observer";
  const main = "./index.js";
  json(join(plugin,"package.json"), {
    name:id, version:"0.0.1", private:true, type:"module",
    openclaw:{extensions:[main],runtimeExtensions:[main]},
  });
  json(join(plugin,"openclaw.plugin.json"), {
    id, name:"Lifeline observer", description:"Synthetic Gateway lifecycle probe",
    activation:{onStartup:true}, configSchema:{type:"object",properties:{},additionalProperties:false},
  });
  writeFileSync(join(plugin,main), [
    'import { appendFileSync } from "node:fs";',
    'const path = '+JSON.stringify(hookLog)+';',
    'export default {id:"lifeline-observer",name:"Lifeline observer",register(api){',
    '  for(const event of ["gateway_start","gateway_stop","session_end"]) {',
    '    api.on(event,()=>{appendFileSync(path,event+":"+process.pid+"\\n");});',
    '  }',
    '}};',
  ].join("\n"));
  json(config,{
    gateway:{mode:"local", bind:"loopback", port, auth:{mode:"token",token:randomUUID()}},
    plugins:{load:{paths:[plugin]},entries:{[id]:{enabled:true}}},
    models:{providers:{probe:{
      baseUrl:"http://"+address+":"+modelPort+"/v1", api:"openai-completions", apiKey:"synthetic",
      models:[{id:"smoke",name:"smoke"}],
    }}},
    agents:{defaults:{model:"probe/smoke",utilityModel:"",workspace:workspace.replaceAll("\\","/"),skipBootstrap:true}},
  });

  report("starting",{node:process.version,externalPlugin:id,transport:"synchronous pipe"});
  gateway = launch("gateway",["gateway","run"],true);
  const alive = () => {
    assert(!gateway.exited && !gateway.error, "Gateway exited or lost stdin before host EOF");
    assert.equal(gateway.child.exitCode,null);
  };
  const httpReady = async () => {
    alive();
    try {
      const r = await fetch("http://"+address+":"+port+"/health", {
        signal:AbortSignal.timeout(2000),redirect:"error",
      });
      await r.body?.cancel();
      return r.status === 200;
    } catch { return false; }
  };
  assert(await until(httpReady,120_000), "Gateway did not open its loopback health endpoint");
  report("health-ready");
  turn = launch("agent",["agent","--session-id",randomUUID(),"-m",prompt,"--timeout","300"]);
  const finished = () => {
    alive();
    assert(!turn.error,"agent CLI could not start");
    return turn.exited;
  };
  const settled = await until(finished,mode==="before" ? 100_000 : 150_000);
  report("turn-without-input",{settled,requests,inputs,hooks:events(),stdinBytes:written});
  if (mode==="before") {
    assert(!settled && requests===0, "baseline did not reproduce stalled agent turn");
    assert(await httpReady(),"baseline Gateway stopped serving health during the stall");
    // Only the negative control releases a pending read. EOF comes later.
    written++;
    gateway.child.stdin.write("\n");
    report("baseline-release",{stdinBytes:written});
    assert(await until(finished,90_000),"one byte did not release the stalled turn");
  } else {
    assert(settled,"turn failed to finish while the host held stdin open without writing");
    assert.equal(gateway.child.stdin.bytesWritten,0);
  }
  assert.equal(turn.code,0,"agent CLI failed");
  assert.equal(requests,1,"expected a single inference");
  assert.equal(inputs,1,"the model did not receive the synthetic prompt");
  assert(read(turn.file).includes(answer),"the model response did not reach the CLI");
  alive();
  const settledGateway = async () => {
    alive();
    const probe = async (path) => {
      const r = await fetch("http://"+address+":"+port+path, {signal:AbortSignal.timeout(2000),redirect:"error"});
      const body = await r.json();
      return r.ok && body;
    };
    try {
      const ready = await probe("/readyz");
      const startup = await probe("/startupz");
      return ready?.ready===true && startup?.ok===true && startup.status==="started";
    } catch { return false; }
  };
  assert(await until(settledGateway,45_000),"Gateway failed readiness or startup checks after the turn");
  report("ready",{ready:true,startup:"started"});
  const hooksBefore = events();
  assert(!hooksBefore.some(s=>s.startsWith("gateway_stop:")),"an early stop would invalidate this check");
  report("turn-complete",{requests,inputs,answerMatched:true,stdinBytes:written,hooks:hooksBefore});
  const eof = performance.now();
  gateway.child.stdin.end();
  assert(await until(()=>gateway.exited,30_000),"Gateway did not exit within 30 s of EOF");
  const elapsed = Math.round(performance.now()-eof);
  const hooks = events();
  const stops = hooks.filter(s=>s.startsWith("gateway_stop:"));
  const output = read(gateway.file);
  const sawEOF = /stdin lifeline closed/.test(output);
  const failedClose = /shutdown step failed \(gateway close\)|Spawn broker readiness deadline exceeded/i.test(output);
  report("closed",{elapsedMs:elapsed,code:gateway.code,signal:gateway.signal,hooks,sawEOF,
                   failedClose,requests,stdinBytes:written,forced:false});
  assert.equal(gateway.code,0,"non-zero Gateway exit after EOF");
  assert.equal(gateway.signal,null);
  assert(!failedClose,"Gateway reported incomplete cleanup");
  assert.equal(requests,1);
  assert(stops.length>0,"the external plugin did not receive gateway_stop");
  assert(stops.some(s=>hooksBefore.includes(s.replace("gateway_stop:","gateway_start:"))),
         "no matched gateway_start and gateway_stop in the same process");
  report("pass",{baselineRecovered:mode==="before",elapsedMs:elapsed});
} catch (error) {
  // Omit config, generated credentials, request contents and raw process output.
  for (const [label,run] of [["gateway",gateway],["agent",turn]]) {
    if (!run) continue;
    const log = read(run.file);
    const clues = log.match(/(?:error|warn|failed|invalid|unavailable|denied|missing|not found|lifeline|broker|listening|startup).{0,145}/ig)??[];
    const safe = clues.slice(-10).map(s=>s.replaceAll(home,"<tmp>").replace(/[a-zA-Z0-9_-]{24,}/g,"<id>"));
    report(label+"-diagnostic",{code:run.code,error:run.error,clues:safe});
  }
  report("failed",{reason:error.message,requests,inputs,hooks:events(),stdinBytes:written});
  process.exitCode = 1;
} finally {
  if (gateway && !gateway.exited) {
    gateway.child.stdin?.end();
    await until(()=>gateway.exited,5000);
  }
  for (const child of children) {
    if (!child.pid || child.exitCode!==null || child.signalCode!==null) continue;
    report("emergency-cleanup",{pid:child.pid,forced:true});
    process.exitCode = 1;
    const killed = spawnSync(join(env.SystemRoot,"System32","taskkill.exe"),["/PID",String(child.pid),"/T","/F"],
                             {stdio:"ignore",timeout:10_000,env,windowsHide:true});
    if (killed.status!==0) child.kill();
  }
  model.close();
  model.closeAllConnections();
  await until(()=>children.size===0,5000);
  rmSync(home,{recursive:true,force:true,maxRetries:8,retryDelay:150});
}
