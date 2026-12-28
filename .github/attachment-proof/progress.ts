import { mkdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { once } from "node:events";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { loadSessionEntry,loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { createChatFixture,sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";
import { initializeGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { requireActivePluginRegistry } from "../plugins/runtime.js";
import { writeOpenAiResponsesSse } from "../../test/helpers/openai-responses-sse.js";

it("observes a real progress hook narrowing model-authored attachments", {timeout: 200_000}, async()=>{
 await withOpenClawTestState(kernelGatewayTestStateOptions("progress-media"), async()=>{
  let workspace="",count=0,answers=0;
  const authored="Gathering files\nMEDIA:art/cover other/detail.png";
  const after="Gathering files\nMEDIA:other/detail.png\nMEDIA:added/injected.png";
  const fixture=createChatFixture("progress-proof",{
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
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a6sAAAAASUVORK5CYII=","base64");
  const names=["art/cover","other/detail.png","added/injected.png"];
  let watcher,release=()=>{};
  try{
    await fixture.start();
    const registry=requireActivePluginRegistry();
    const hook={pluginId:"sample-narrowing-hook",hookName:"before_message_write",source:"test",handler:({message})=>{
     if(message.role!=="assistant"||!Array.isArray(message.content))return;
     for(const block of message.content) if(block.type==="text"&&block.text===authored){
       count++;
       console.log("Hook narrowed an authored progress pair to the second reference and appended an unrelated fixture",block.textSignature);
       block.text=after;
       return {message};
     }
    }};
    registry.typedHooks.push(hook); initializeGlobalHookRunner(registry);
    release=()=>{const i=registry.typedHooks.indexOf(hook); if(i>=0)registry.typedHooks.splice(i,1);};
    for(const name of names){
      await mkdir(join(workspace,name.split("/")[0]),{recursive:true});
      await writeFile(join(workspace,name),png);
    }
    const {key}=await fixture.client.request("sessions.create",{agentId:"main"});
    watcher=spawn("python3",["-u","-c",`
import sys,os,ctypes,struct
lib=ctypes.CDLL(None)
fd=lib.inotify_init1(os.O_NONBLOCK)
watches={lib.inotify_add_watch(fd,os.fsencode(s),0x21):i for i,s in enumerate(sys.argv[1:])}
assert len(watches)==3 and -1 not in watches
print("ready",flush=True)
sys.stdin.readline()
seen=set()
try:
 while True:
  events=os.read(fd,65536)
  for offset in range(0,len(events),16):
   wd,mask,_,size=struct.unpack_from("iIII",events,offset)
   if mask & 0x21: seen.add(watches[wd])
except BlockingIOError: pass
print(",".join(map(str,sorted(seen))),flush=True)
`,...names.map(n=>join(workspace,n))],{stdio:["pipe","pipe","inherit"]});
    const [ready]=await once(watcher.stdout,"data");
    expect(ready.toString().trim()).toBe("ready");
    await sendChatAndWait(fixture.client,key,"Show progress, then finish.",90000);
    const scope={sessionKey:key,agentId:"main"};
    const sessionId=loadSessionEntry(scope)!.sessionId;
    const rows=await loadTranscriptEvents({...scope,sessionId});
    const assistant=rows.filter(row=>row.message?.role==="assistant");
    console.log("redacted stored progress",JSON.stringify(assistant.map(row=>[row.message.content.map(b=>[b.type,b.textSignature,b.text?.includes("injected")]),row.message.openclawDelivery?.mediaUrls,row.message.openclawDisplayContent?.map(b=>b.type)])));
    const {messages}=await fixture.client.request("chat.history",{sessionKey:key,limit:20});
    const replies=messages.filter(m=>m.role==="assistant");
    const content=replies.flatMap(m=>m.content);
    console.log("chat.history blocks",JSON.stringify(content.map(b=>[b.type,b.alt??b.attachment?.label??"",b.text?.includes("Finished.")])));
    const observed=once(watcher.stdout,"data");watcher.stdin.end("done\n");
    const [reads]=await observed;
    const accessed=reads.toString().trim().split(",").filter(Boolean).map(n=>names[Number(n)]);
    console.log("Linux inotify fixture opens/reads",accessed,"hook count",count);
    expect(count).toBeGreaterThan(0);
    expect(accessed).toEqual(["other/detail.png"]);
    const attachments=content.filter(b=>b.type==="image"||b.type==="attachment");
    expect(attachments.map(b=>b.alt??b.attachment?.label)).toEqual(["detail.png"]);
    expect(content.some(b=>b.text?.includes("Finished."))).toBe(true);
    const {url}=await fixture.client.request("artifacts.download",{sessionKey:key,artifactId:attachments[0].artifactId});
    const response=await fetch(new URL(url,fixture.connection.url.replace("ws:","http:")));
    expect(response.status).toBe(200);expect(Buffer.from(await response.arrayBuffer()).equals(png)).toBe(true);
    console.log("Retained progress image downloaded with original bytes, added and removed files never opened");
  }finally{watcher?.kill();release();await fixture.close();}
 });
});
