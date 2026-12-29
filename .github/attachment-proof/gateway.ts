import { mkdir, writeFile, rm } from "node:fs/promises";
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
    ["art/cover.draft","other/detail.png"],
    ["reports/Quarterly Finance/2026.final Draft/summary.pdf"],
    ["reports/Sample Folder/Sample Report.pdf"],
    ["media/First Album/one.png","media/Second Album/two.png"],
    ["reports/Quarterly reports/summary.pdf"],
    ["reports/v1.beta Draft/summary.pdf"],
    ["reports/v1.2 Draft/summary.pdf"],
    ["reports/Q4.final Draft/summary.pdf"],
    ["art/front.png","other/back.png"],
    ["art/first.png","media/Second Album/last.png"]
  ];
  const version=process.env.PROOF_MODE;
  const sessions=[];
  const inspect=async(key:string,stage:string)=>{
    const {messages}=await fixture.client.request("chat.history",{sessionKey:key,limit:20});
    const replies=messages.filter(m=>m.role==="assistant");
    const content=replies.flatMap(m=>m.content);
    const result=content.map(b=>[b.type,b.text??b.attachment?.label??b.alt??b.fileName??b.attachment?.code,b.attachment?.mimeType??b.mimeType??null, (b.artifactId??b.attachment?.artifactId??"").slice(-12)]);
    console.log(version,stage,"chat.history",JSON.stringify(result));
    return result;
  };
  try{
    await fixture.start();
    for(const files of cases){
      for(const file of files){
        const name=join(workspace,file);
        await mkdir(dirname(name),{recursive:true});
        await writeFile(name,file.endsWith(".pdf")||file.endsWith("cover")||file.endsWith(".draft")?Buffer.from("%PDF-1.4\n%synthetic "+file+"\n%%EOF"):png);
      }
      if(files[0]==="art/cover.draft"){
        const joined=join(workspace,files.join(" "));
        await mkdir(dirname(joined),{recursive:true});
        await writeFile(joined,png);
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
      for(const files of cases){
        for(const file of files) await rm(join(workspace,file),{force:true});
      }
      await rm(join(workspace,"art/cover.draft other/detail.png"));
      console.log("Deleted all workspace source files before reopening.");

      const {replaceTranscriptEvents}=await import("../config/sessions/session-accessor.sqlite-transcript-write.test-support.js");
      const legacy={"key":"agent:main:dashboard:9f728b62-ae0b-4c0c-bb48-afb188ed1c64","id":"4583bcf2-b0d7-483a-9cf3-e4e2f75df8a9","raw":["Ready\nMEDIA:art/cover other/detail.png"],"mediaUrls":["art/cover","other/detail.png"],"display":[{"type":"text","text":"Ready"},{"type":"attachment","attachment":{"artifactId":"artifact_managed_media_56c40b1c-6962-4cb0-800f-82f7621b5a47","url":"/api/chat/media/outgoing/agent%3Amain%3Adashboard%3A9f728b62-ae0b-4c0c-bb48-afb188ed1c64/56c40b1c-6962-4cb0-800f-82f7621b5a47/full","kind":"document","label":"cover.pdf","mimeType":"application/pdf","sizeBytes":35}},{"type":"image","artifactId":"artifact_managed_image_ab1f01f5-c305-450a-acf4-c50204fbe7d3","url":"/api/chat/media/outgoing/agent%3Amain%3Adashboard%3A9f728b62-ae0b-4c0c-bb48-afb188ed1c64/ab1f01f5-c305-450a-acf4-c50204fbe7d3/full","openUrl":"/api/chat/media/outgoing/agent%3Amain%3Adashboard%3A9f728b62-ae0b-4c0c-bb48-afb188ed1c64/ab1f01f5-c305-450a-acf4-c50204fbe7d3/full","alt":"detail.png","mimeType":"image/png","width":1,"height":1,"sizeBytes":68}],"result":[["text","Ready",null,""],["attachment","cover.pdf","application/pdf","82f7621b5a47"],["image","detail.png","image/png","c50204fbe7d3"]]};
      console.log("Restoring v2026.12.18",JSON.stringify({raw:legacy.raw,mediaUrls:legacy.mediaUrls,expected:legacy.result}));
      for(const layout of ["saved-display","mixed-content"]){
        const key=layout==="saved-display"?legacy.key:"agent:main:dashboard:legacy-mixed";
        await fixture.client.request("sessions.create",{key,agentId:"main"});
        const scope={agentId:"main",sessionKey:key};
        const sessionId=loadSessionEntry(scope)!.sessionId;
        const text={type:"text",text:legacy.raw[0]};
        const blocks=legacy.display.filter(b=>b.type!=="text");
        expect(blocks).toHaveLength(2);
        const restored={role:"assistant",openclawDelivery:{mediaUrls:legacy.mediaUrls},...(layout==="saved-display"?{content:[text],openclawDisplayContent:legacy.display}:{content:[text,...blocks]})};
        await replaceTranscriptEvents({...scope,sessionId},[{type:"session",version:3,id:sessionId},{type:"message",id:legacy.id,message:restored}]);
        const restoredResult=await inspect(key,layout);
        expect.soft(restoredResult).toEqual(legacy.result);
        sessions.push({key,result:legacy.result,files:legacy.mediaUrls});
      }
    }
    await fixture.restart();
    for(const {key,result,files} of sessions){
      const after=await inspect(key,"reopened");
      expect.soft(after).toEqual(result);
      const scope={agentId:"main",sessionKey:key};
      const sessionId=loadSessionEntry(scope)!.sessionId;
      const rows=await loadTranscriptEvents({...scope,sessionId});
      const authors=rows.filter(row=>row.message?.role==="assistant");
      expect.soft(authors).toHaveLength(1);
      expect.soft(authors[0]?.message?.content?.[0]?.text).toEqual("Ready\nMEDIA:"+files.join(" "));

      if (version==="candidate") {
        expect.soft(after.map(b=>b[1])).toEqual(["Ready",...files.map(f=>f==="art/cover"?"cover.pdf":f==="art/cover.draft"?"cover.pdf":f.split("/").at(-1))]);
        if(files[0]==="art/cover.draft") expect.soft(after.map(b=>b[2])).toEqual([null,"application/pdf","image/png"]);
        expect.soft(after.filter(b=>b[3]).length).toBe(files.length);
        expect.soft(new Set(after.filter(b=>b[3]).map(b=>b[3])).size).toBe(files.length);
      }
    }
    expect(fixture.errors).toHaveLength(0);
  }finally{await fixture.close();}
 });
});
