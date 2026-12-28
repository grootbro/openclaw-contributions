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
            await writeFile(join(process.env.RUNNER_TEMP!,"legacy.json"),JSON.stringify({key,id:row.id,raw,mediaUrls:m.openclawDelivery.mediaUrls,display:m.openclawDisplayContent,result}));
          }
        }
      }
      sessions.push({key,result,files});
      if(version==="release")break;
    }
    await fixture.restart();
    for(const {key,result,files} of sessions){
      const after=await inspect(key,"reopened");
      expect(after).toEqual(result);
    }
    expect(fixture.errors).toHaveLength(0);
  }finally{await fixture.close();}
 });
});
