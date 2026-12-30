import { mkdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { once } from "node:events";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { loadSessionEntry,loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { createChatFixture,sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";
import { initializeGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { requireActivePluginRegistry } from "../plugins/runtime.js";
import { writeOpenAiResponsesSse } from "../../test/helpers/openai-responses-sse.js";

const cover="art/cover";
const detail="other/detail.png";
const joined=cover+" "+detail;
const injected="added/injected.png";
const unquoted="Gathering files\nMEDIA:"+joined;
const quoted='Gathering files\nMEDIA:"'+joined+'"';
const captionText="Before\nMEDIA:art/one.png and other/two.png\nAfter";
const scenarios=[
 {name:"list-caption",authored:captionText,after:captionText,expected:["art/one.png","other/two.png"]},
 {name:"originals-only",authored:unquoted,after:unquoted,expected:[cover,detail]},
 {name:"remove-and-inject",authored:unquoted,after:"Gathering files\nMEDIA:"+detail+"\nMEDIA:"+injected,expected:[detail]},
 {name:"list-to-quoted",authored:unquoted,after:quoted,expected:[cover,detail]},
 {name:"quoted-to-list",authored:quoted,after:unquoted,expected:[joined]},
];

for (const {name:scenario,authored,after,expected} of scenarios) {
it("observes a real progress hook preserving authored attachments: "+scenario, {timeout: 200_000}, async()=>{
 await withOpenClawTestState(kernelGatewayTestStateOptions("progress-media-"+scenario), async()=>{
  let workspace="",count=0,answers=0;
  const fixture=createChatFixture("progress-proof-"+scenario,{
   configure:cfg=>{
    workspace=cfg.agents!.defaults!.workspace!;
    return {...cfg,plugins:{slots:{memory:"none"}},tools:{profile:"minimal",codeMode:false,toolSearch:false}};
   },
   respond:async (body,_session,res)=>{
    if(body.includes("conversationLabelSource"))return "Progress proof";
    if(answers++)return "Finished.";
    const output=[authored,"Finished."].map((text,i)=>({type:"message",id:"msg_progress"+i,role:"assistant",phase:i===0?"commentary":"final_answer",status:"completed",content:[{type:"output_text",text,annotations:[]}]}));
    const events=output.flatMap((item,output_index)=>{
      const text=item.content[0].text;
      return [
       {type:"response.output_item.added",output_index,item:{...item,status:"in_progress",content:[]}},
       {type:"response.output_text.delta",item_id:item.id,output_index,content_index:0,delta:text},
       {type:"response.output_text.done",item_id:item.id,output_index,content_index:0,text},
       {type:"response.output_item.done",output_index,item},
      ];
    });
    writeOpenAiResponsesSse(res,[...events,{type:"response.completed",response:{id:"resp_progress",status:"completed",output,usage:{input_tokens:2,output_tokens:8,total_tokens:10}}}]);
   }
  });
  // detail.png has the same basename in two different source directories.
  // Identify the publication by its downloaded bytes, not just its filename.
  const sources=new Map<string,Buffer>([
    ["art/one.png",createSolidPngBuffer(3,2,{r:255,g:0,b:55})],
    ["other/two.png",createSolidPngBuffer(4,2,{r:45,g:10,b:155})],
    [cover,Buffer.from("%PDF-1.4\n%synthetic cover\n%%EOF")],
    [detail,createSolidPngBuffer(2,1,{r:0,g:255,b:0})],
    [joined,createSolidPngBuffer(3,1,{r:0,g:0,b:255})],
    [injected,createSolidPngBuffer(4,1,{r:255,g:0,b:0})],
  ]);
  const names=scenario==="list-caption"?expected:scenario==="originals-only"?[cover,detail]:[cover,detail,scenario==="remove-and-inject"?injected:joined];
  let watcher,release=()=>{};
  try{
    await fixture.start();
    const registry=requireActivePluginRegistry();
    const hook={pluginId:"sample-narrowing-hook",hookName:"before_message_write",source:"test",handler:({message})=>{
     if(message.role!=="assistant"||!Array.isArray(message.content))return;
     for(const block of message.content) if(block.type==="text"&&block.text===authored){
       count++;
       console.log("before_message_write",JSON.stringify({scenario,authored,after,signature:block.textSignature}));
       block.text=after;
       return {message};
     }
    }};
    registry.typedHooks.push(hook); initializeGlobalHookRunner(registry);
    release=()=>{const i=registry.typedHooks.indexOf(hook); if(i>=0)registry.typedHooks.splice(i,1);};
    for(const name of names){
      const file=join(workspace,name);
      await mkdir(dirname(file),{recursive:true});
      await writeFile(file,sources.get(name)!,{flag:"wx"});
    }
    const {key}=await fixture.client.request("sessions.create",{agentId:"main"});
    watcher=spawn("python3",["-u","-c",`
import sys,os,ctypes,struct
lib=ctypes.CDLL(None)
fd=lib.inotify_init1(os.O_NONBLOCK)
watches={lib.inotify_add_watch(fd,os.fsencode(s),0x21):i for i,s in enumerate(sys.argv[1:])}
assert len(watches)==len(sys.argv)-1 and -1 not in watches
print("ready",flush=True)
sys.stdin.readline()
events_seen=[]
try:
 while True:
  events=os.read(fd,65536)
  for offset in range(0,len(events),16):
   wd,mask,_,size=struct.unpack_from("iIII",events,offset)
   assert not (mask & 0x4000) and size==0 and wd in watches
   if mask & 0x21: events_seen.append([watches[wd],mask])
except BlockingIOError: pass
import json
print(json.dumps(events_seen),flush=True)
`,...names.map(n=>join(workspace,n))],{stdio:["pipe","pipe","inherit"]});
    const [ready]=await once(watcher.stdout,"data");
    expect(ready.toString().trim()).toBe("ready");
    await sendChatAndWait(fixture.client,key,"Show progress, then finish.",90000);
    const scope={sessionKey:key,agentId:"main"};
    const sessionId=loadSessionEntry(scope)!.sessionId;
    const rows=await loadTranscriptEvents({...scope,sessionId});
    const assistant=rows.filter(row=>row.message?.role==="assistant");
    console.log("redacted stored progress",scenario,JSON.stringify(assistant.map(row=>({
      content:row.message.content.map(b=>[b.type,b.textSignature,b.text===after]),
      mediaCount:row.message.openclawDelivery?.mediaUrls?.length,
      display:row.message.openclawDisplayContent?.map(b=>b.type),
    }))));
    const {messages}=await fixture.client.request("chat.history",{sessionKey:key,limit:20});
    const content=messages.filter(m=>m.role==="assistant").flatMap(m=>m.content);
    const attachments=content.filter(b=>b.type==="image"||b.type==="attachment");
    const ids=attachments.map(b=>b.artifactId??b.attachment?.artifactId);
    const labels=attachments.map(b=>b.alt??b.attachment?.label);
    const published:string[]=[];
    for(const artifactId of ids) {
      if(!artifactId){published.push("missing-id");continue;}
      const {url}=await fixture.client.request("artifacts.download",{sessionKey:key,artifactId});
      const response=await fetch(new URL(url,fixture.connection.url.replace("ws:","http:")));
      const bytes=Buffer.from(await response.arrayBuffer());
      expect.soft(response.status).toBe(200);
      published.push(names.find(n=>bytes.equals(sources.get(n)!))??"unknown-bytes");
    }
    // Watch until history and every download complete. Multiple opens per
    // source are permitted and concurrent file reads may finish out of order.
    let reads="";
    watcher.stdout.on("data",chunk=>{reads+=chunk.toString();});
    const closed=once(watcher,"close");
    watcher.stdin.end("done\n");
    const [exitCode]=await closed;
    expect(exitCode).toBe(0);
    const events=JSON.parse(reads) as [number,number][];
    const opened=names.filter((_,i)=>events.some(([index,mask])=>index===i&&(mask&0x20)));
    const accessed=names.filter((_,i)=>events.some(([index,mask])=>index===i&&(mask&0x01)));
    console.log("Linux inotify and Gateway evidence",JSON.stringify({
      scenario,hookCalls:count,expected,opened,accessed,
      events:events.map(([index,mask])=>[names[index],mask]),
      historyLabels:labels,distinctArtifacts:new Set(ids).size,downloadedSourcesInOrder:published,
    }));
    expect(count).toBeGreaterThan(0);
    expect.soft(opened).toEqual(expected);
    expect.soft(accessed).toEqual(expected);
    if(scenario==="list-caption"){
      const words=content.map(b=>b.text??"").join("\n").split(/\s+/).filter(Boolean);
      console.log("CAPTION",JSON.stringify(words));
      expect.soft(words.filter(w=>w==="Before"||w==="and"||w==="After")).toEqual(["Before","and","After"]);
      expect.soft(labels).toEqual(["one.png","two.png"]);
    }else expect.soft(labels).toEqual(expected.map(n=>n===cover?"cover.pdf":"detail.png"));
    expect.soft(new Set(ids).size).toBe(expected.length);
    expect.soft(published).toEqual(expected);
    expect.soft(content.some(b=>b.type==="attachment_error")).toBe(false);
    expect.soft(content.some(b=>b.text?.includes("Finished."))).toBe(true);
    expect(fixture.errors).toHaveLength(0);
  }finally{watcher?.kill();release();await fixture.close();}
 });
});
}
