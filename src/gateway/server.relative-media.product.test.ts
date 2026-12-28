import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { loadSessionEntry,loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { createChatFixture,sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it("delivers workspace files through chat.send and reopens saved chat.history", {timeout: 240_000}, async () => {
 await withOpenClawTestState(kernelGatewayTestStateOptions("relative-media"), async () => {
  let workspace="",answer="";
  const fixture=createChatFixture("relative-media",{
   configure:cfg=>{
    workspace=cfg.agents!.defaults!.workspace!;
    return {...cfg,plugins:{slots:{memory:"none"}},tools:{profile:"minimal",codeMode:false,toolSearch:false}};
   },
   respond:async body=>body.includes("conversationLabelSource")?"Workspace demo":answer
  });
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a6sAAAAASUVORK5CYII=","base64");
  const cases=[
    ["art/cover","other/detail.png"],
    ["reports/Sample Folder/Sample Report.pdf"],
    ["media/First Album/one.png","media/Second Album/two.png"],
    ["reports/Quarterly reports/summary.pdf"],
    ["reports/v1.2 Draft/summary.pdf"]
  ];
  const version=process.env.PROOF_MODE;
  const sessions=[];
  const inspect=async(key:string,stage:string)=>{
    const {messages}=await fixture.client.request("chat.history",{sessionKey:key,limit:20});
    const replies=messages.filter(m=>m.role==="assistant");
    const content=replies.flatMap(m=>m.content);
    const result=content.map(b=>[b.type,b.text??b.attachment?.label??b.alt??b.fileName??b.attachment?.code,b.attachment?.mimeType??b.mimeType, (b.artifactId??b.attachment?.artifactId??"").slice(-12)]);
    console.log(version,stage,"chat.history",JSON.stringify(result));
    return result;
  };
  try{
    await fixture.start();
    for(const files of cases){
      for(const file of files){
        const name=join(workspace,file);
        await mkdir(dirname(name),{recursive:true});
        await writeFile(name,file.endsWith(".pdf")||file.endsWith("cover")?Buffer.from("%PDF-1.4\n%synthetic "+file+"\n%%EOF"):png);
      }
      answer="Ready\nMEDIA:"+files.join(" ");
      const {key}=await fixture.client.request("sessions.create",{agentId:"main"});
      await sendChatAndWait(fixture.client,key,"Please share the requested report.",50000);
      console.log(version,"chat.send completed",JSON.stringify(answer));
      const result=await inspect(key,"live");
      const scope={agentId:"main",sessionKey:key};
      const sessionId=loadSessionEntry(scope)?.sessionId;
      const rows=await loadTranscriptEvents({...scope,sessionId});
      for(const row of rows){
        const m=row.message;
        if(m?.role==="assistant"){
          const raw=m.content.filter(b=>b.type==="text").map(b=>b.text);
          console.log("stored assistant",JSON.stringify({raw,mediaUrls:m.openclawDelivery?.mediaUrls,fields:Object.keys(m)}));
          if(version==="release"&&files[0]==="art/cover"){
            await writeFile(join(process.env.RUNNER_TEMP!,"legacy.json"),JSON.stringify({raw,mediaUrls:m.openclawDelivery?.mediaUrls}));
          }
        }
      }
      sessions.push({key,result,files});
      if(version==="release")break;
    }
    if(version==="candidate"){
      const {replaceTranscriptEvents}=await import("../config/sessions/session-accessor.sqlite-transcript-write.test-support.js");
      const first=sessions[0];
      const scope={agentId:"main",sessionKey:first.key};
      const sessionId=loadSessionEntry(scope)!.sessionId;
      const rows=await loadTranscriptEvents({...scope,sessionId});
      const assistant=rows.find(row=>row.message?.role==="assistant");
      const saved=assistant.message;
      const blocks=saved.openclawDisplayContent.filter(b=>b.type!=="text");
      expect(blocks).toHaveLength(2);
      const legacy={raw:["Ready\nMEDIA:art/cover other/detail.png"],mediaUrls:["art/cover","other/detail.png"]};
      const content=[{type:"text",text:legacy.raw[0]},...blocks];
      const restored={role:"assistant",content,openclawDelivery:{mediaUrls:legacy.mediaUrls},__openclaw:saved.__openclaw};
      await replaceTranscriptEvents({...scope,sessionId},[{type:"session",version:3,id:sessionId},{type:"message",id:assistant.id,message:restored}]);
      console.log("Reopening saved delivery",JSON.stringify(legacy));
      const restoredResult=await inspect(first.key,"legacy");
      expect.soft(restoredResult).toEqual(first.result);
    }
    await fixture.restart();
    for(const {key,result,files} of sessions){
      const after=await inspect(key,"reopened");
      expect.soft(after).toEqual(result);
      if (version==="candidate") {
        expect.soft(after.map(b=>b[1])).toEqual(["Ready",...files.map(f=>f==="art/cover"?"cover.pdf":f.split("/").at(-1))]);
        expect.soft(after.filter(b=>b[3]).length).toBe(files.length);
        expect.soft(new Set(after.filter(b=>b[3]).map(b=>b[3])).size).toBe(files.length);
      }
    }
    expect(fixture.errors).toHaveLength(0);
  }finally{await fixture.close();}
 });
});
