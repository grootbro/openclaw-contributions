import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { expect, it, type TestContext } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import type { OpenClawConfig } from "../../../../src/config/types.openclaw.js";
import { loadOrCreateDeviceIdentity } from "../../../../src/infra/device-identity.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { MODEL_REF, PROOF_TIMEOUT_MS, waitFor } from "./cloud-worker-midturn-loss-fixture.js";
import {
  closeNativeProvider,
  createNativeProvider,
  listenNativeProvider,
  nativeModel,
  writeNativeCompletion,
} from "./native-provider-proof-fixture.js";
import {
  closeWireServer,
  connectWireClient,
  createPairedNodeWorkerHost,
  createPublishedWireWorkspace,
  createWireWorkspaceSettlementWaiter,
  startPairedNodeWorkerGateway,
  type PairedNodeWorkerHost,
} from "./paired-node-worker-wire-fixture.js";
const [providerId,modelId] = MODEL_REF.split("/");
const refs=["art/cover","other/detail.png"];
const mode=process.env.PROOF_MODE;
async function observe(gatewayUrl:string){
  const server=createServer();
  const sockets=new WebSocketServer({server});
  const peers=new Set<WebSocket>();
  const frames:any[]=[];
  const trace:string[]=[];
  const requests=new Set<string>();
  const acked=new Set<string>();
  const finished=new Set<string>();
  sockets.on("connection",(downstream,req)=>{
    const upstream=new WebSocket(new URL(req.url??"/",gatewayUrl));
    const pending:RawData[]=[];
    peers.add(downstream);peers.add(upstream);
    const close=()=>{downstream.terminate();upstream.terminate();peers.delete(upstream);peers.delete(downstream)};
    downstream.on("close",close);upstream.on("close",close);
    downstream.on("error",close);upstream.on("error",close);
    downstream.on("message",(data)=>{
      const frame=JSON.parse(rawDataToString(data));
      if (frame.method) trace.push(frame.method);
      if(frame.type==="req"&&frame.method==="worker.live-event"){
        const {event,runId,seq}=frame.params;
        trace.push([seq,event.kind,event.payload?.phase??"",event.payload?.text?.includes("MEDIA:"),event.payload?.mediaUrls?.length,Object.keys(event.payload??{}).join(",")].join(":"));
        if(event.kind==="assistant"&&event.payload?.mediaUrls?.length){
          frames.push({runId,seq,mediaUrls:event.payload.mediaUrls});
          requests.add(frame.id);
        }
        if(event.kind==="lifecycle"&&event.payload?.phase==="finishing")finished.add(runId);
      }
      if(upstream.readyState===WebSocket.OPEN)upstream.send(data);else pending.push(data);
    });
    upstream.on("open",()=>{for(const data of pending.splice(0)) upstream.send(data)});
    upstream.on("message",(data)=>{
      const frame=JSON.parse(rawDataToString(data));
      if(frame.type==="res"&&requests.has(frame.id)&&frame.ok)acked.add(frame.id);
      if(downstream.readyState===WebSocket.OPEN)downstream.send(data);
    });
  });
  await new Promise<void>((ok,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",ok)});
  return {frames,trace,acked,finished,url:"ws://127.0.0.1:"+server.address()!.port,async close(){
    for(const peer of peers)peer.terminate();
    sockets.close();await closeWireServer(server);
  }};
}
it("checks the real worker.live-event requests and Gateway acknowledgement for two files",
{timeout:PROOF_TIMEOUT_MS+180000},async context=>{
  const gatewayOwner=createQaGatewayChild();
  let node:PairedNodeWorkerHost|undefined;
  let operator:Awaited<ReturnType<typeof connectWireClient>>|undefined;
  let observer:Awaited<ReturnType<typeof observe>>|undefined;
  const errors:unknown[]=[];
  const prompt="Get the two synthetic assets "+randomUUID();
  let asked=0;
  const provider=createNativeProvider(async(request,response,body)=>{
    const turn=body.includes(prompt);
    if(turn)asked++;
    writeNativeCompletion(response,"worker-qa-"+randomUUID(),modelId!,turn?"Ready\nMEDIA:"+refs.join(" "):"Preview assets");
  },(error,response)=>{errors.push(error);response.destroy()});
  await runQaGatewayTestFixture(context,async({createTempDir,signal})=>{
    const root=createTempDir("worker-media-");
    const baseUrl=await listenNativeProvider(provider);
    const identity=loadOrCreateDeviceIdentity({env:{...process.env,OPENCLAW_STATE_DIR:path.join(root,"node-state")}});
    const providers={[providerId!]:{apiKey:"synthetic-test",api:"openai-completions" as const,baseUrl,models:[nativeModel(modelId!,{maxTokens:128})]}};
    const gateway=await startPairedNodeWorkerGateway({
      owner:gatewayOwner,providerBaseUrl:"http://127.0.0.1:1",nativeWorkerDeviceId:identity.deviceId,
      command:{executablePath:process.execPath,argsPrefix:[path.resolve("dist/index.js")],tempParentDir:root},
      mutateConfig:cfg=>({...cfg,models:{...cfg.models,providers:{...cfg.models?.providers,...providers}}})
    });
    operator=await connectWireClient({gateway,role:"operator",identity:null});
    await operator.request("sessions.subscribe",{});
    const folder=path.join(root,"existing-folder");
    for(const file of refs)fs.mkdirSync(path.dirname(path.join(folder,file)),{recursive:true});
    fs.writeFileSync(path.join(folder,refs[0]),"%PDF-1.4\n%synthetic\n%%EOF");
    fs.writeFileSync(path.join(folder,refs[1]),Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a6sAAAAASUVORK5CYII=","base64"));
    fs.writeFileSync(path.join(folder,"AGENTS.md"),"# Rules\n- Be brief.\n");
    observer=await observe(gateway.wsUrl);
    node=await createPairedNodeWorkerHost({gateway,operator,root,capacity:1,nodeConfig:{models:{providers}},deviceFolders:[folder],workerGatewayUrl:observer.url});
    const key="agent:qa:preview-media";
    await operator.request("sessions.create",{key,agentId:"qa",deviceFolder:{deviceId:identity.deviceId,path:folder}});
    await operator.request("sessions.dispatch",{key,deviceId:identity.deviceId},{timeoutMs:PROOF_TIMEOUT_MS});
    await operator.request("sessions.messages.subscribe",{key});
    const runId=randomUUID();
    const sent=await operator.request("chat.send",{sessionKey:key,message:prompt,deliver:false,idempotencyKey:runId});
    const turn=sent.runId??runId;
    let result;
    do{
      result=await operator.request("agent.wait",{runId:turn,timeoutMs:PROOF_TIMEOUT_MS},{timeoutMs:PROOF_TIMEOUT_MS+5000});
    }while(result.status==="pending");
    await node.waitForWorkersIdle();
    const observed=observer.frames.map(f=>({seq:f.seq,mediaUrls:f.mediaUrls,terminal:observer!.finished.has(f.runId),sameTurn:f.runId===turn}));
    const report={mode,asked,status:result.status,method:"worker.live-event",kind:"assistant",observed,acknowledgements:observer.acked.size,trace:observer.trace};
    console.log("WORKER_PROOF",JSON.stringify(report));
    fs.writeFileSync(path.join(process.env.RUNNER_TEMP!,"worker-proof.json"),JSON.stringify(report));
    expect(errors).toEqual([]);
    expect(asked).toBeGreaterThan(0);
    expect(result.status).toBe("ok");
    expect(observer.acked.size).toBeGreaterThan(0);
    expect(observed.length).toBeGreaterThan(0);
    for(const f of observed){
      expect(f.terminal).toBe(true);
      expect(f.sameTurn).toBe(true);
      expect(f.mediaUrls).toEqual(mode==="before"?[refs.join(" ")]:refs);
    }
  },async()=>{await node?.stop();await observer?.close()},async()=>{await operator?.stopAndWait({timeoutMs:2000})},
  ()=>stopQaGatewayFixture(gatewayOwner),()=>closeNativeProvider(provider));
});
