import { mkdir, writeFile, unlink, rmdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { expect, it } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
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
  const quotedSource="art/cover other/detail.png";
  const separate=["art/cover","other/detail.png"];
  const blue=createSolidPngBuffer(2,1,{r:0,g:0,b:255});
  const bytesFor=(file:string) => file.endsWith(".pdf")||file.endsWith("cover")||file.endsWith(".draft")
    ? Buffer.from("%PDF-1.4\n%synthetic "+file+"\n%%EOF")
    : file==="other/two.png" || file===quotedSource || file==="art/cover.draft other/detail.png" ? blue : png;
  const prior=[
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
  type Scenario = { files:string[]; raw?:string; extras?:string[]; sibling?:string; verifyBytes?:boolean };
  const cases:Scenario[]=[
    {files:["art/one.png","other/two.png"],raw:"Ready\nMEDIA:art/one.png and other/two.png\nDone",verifyBytes:true},
    {files:["Year End/report.pdf","First Album/photo.png"],verifyBytes:true},
    {files:["reports/2026.pdf Final Draft/summary.pdf"],verifyBytes:true},
    {files:["reports/2026.pdf Draft/summary.pdf"],verifyBytes:true},
    {files:["reports/2026.pdf","Draft/summary.pdf"],extras:["reports/2026.pdf Draft/summary.pdf"],verifyBytes:true},
    ...prior.map(files=>({files,extras:files[0]==="art/cover.draft"?[files.join(" ")]:[]})),
    {files:[...separate,quotedSource],raw:`Ready\nMEDIA:${quotedSource}\nMEDIA:"${quotedSource}"`,verifyBytes:true},
    {files:[quotedSource,...separate],raw:`Ready\nMEDIA:"${quotedSource}"\nMEDIA:${quotedSource}`,verifyBytes:true},
    {files:["reports/Quarterly Finance/2026.pdf Draft/summary.pdf"],verifyBytes:true},
    {files:["reports/Quarterly Finance/summary.pdf"],sibling:"reports/Quarterly",verifyBytes:true},
  ];
  const version=process.env.PROOF_MODE;
  const sessions=[];
  const storedIds=new Map<string,string[]>();
  const inspect=async(key:string,stage:string)=>{
    const {messages}=await fixture.client.request("chat.history",{sessionKey:key,limit:20});
    const replies=messages.filter(m=>m.role==="assistant");
    const content=replies.flatMap(m=>m.content);
    const ids=content.map(b=>b.artifactId??b.attachment?.artifactId).filter(Boolean);
    if(stage==="reopened") expect.soft(ids).toEqual(storedIds.get(key));
    else storedIds.set(key,ids);
    const result=content.map(b=>[b.type,b.text??b.attachment?.label??b.alt??b.fileName??b.attachment?.code,b.attachment?.mimeType??b.mimeType??null, (b.artifactId??b.attachment?.artifactId??"").slice(-12)]);
    console.log(version,stage,"chat.history",JSON.stringify(result));
    return result;
  };
  try{
    await fixture.start();
    for(const {files,raw,sibling,extras=[],verifyBytes} of cases){
      const created=new Set([...files,...extras]);
      if(sibling)await mkdir(join(workspace,sibling),{recursive:true});
      for(const file of created){
        const name=join(workspace,file);
        await mkdir(dirname(name),{recursive:true});
        await writeFile(name,bytesFor(file),{flag:"wx"});
      }
      answer=raw??"Ready\nMEDIA:"+files.join(" ");
      const {key}=await fixture.client.request("sessions.create",{agentId:"main"});
      await sendChatAndWait(fixture.client,key,"Please share the requested report.",50000);
      console.log(version,"chat.send completed",JSON.stringify(answer));
      const result=await inspect(key,"live");
      if(version==="before"){
        expect(result.map(row=>row[1])).not.toEqual(["Ready","summary.pdf"]);
        expect(result.some(row=>String(row[1]).includes("Final"))).toBe(true);
        console.log("BEFORE: full file present, incomplete caption and no complete PDF", JSON.stringify(result));
        return;
      }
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
      sessions.push({key,result,files,original:answer,verifyBytes});
      if(version==="release")break;
      for(const file of created) await unlink(join(workspace,file));
      if(sibling)await rmdir(join(workspace,sibling));
    }
    if(version==="candidate"){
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
        sessions.push({key,result:legacy.result,files:legacy.mediaUrls,original:legacy.raw[0]});
      }
    }
    await fixture.restart();
    for(const {key,result,files,original,verifyBytes} of sessions){
      const after=await inspect(key,"reopened");
      expect.soft(after).toEqual(result);
      const scope={agentId:"main",sessionKey:key};
      const sessionId=loadSessionEntry(scope)!.sessionId;
      const rows=await loadTranscriptEvents({...scope,sessionId});
      const authors=rows.filter(row=>row.message?.role==="assistant");
      expect.soft(authors).toHaveLength(1);
      expect.soft(authors[0]?.message?.content?.[0]?.text).toEqual(original);

      if (version==="candidate") {
        const isListCaption=files[0]==="art/one.png";
        if(isListCaption){
          expect.soft(after.filter(b=>b[0]==="text").map(b=>b[1]).join("\n").split(/\s+/).filter(Boolean)).toEqual(["Ready","and","Done"]);
          expect.soft(after.filter(b=>b[0]!=="text").map(b=>b[1])).toEqual(["one.png","two.png"]);
          expect.soft(after[0][1]).toBe("Ready");
          expect.soft(after.at(-1)[1]).toContain("Done");
        }else expect.soft(after.map(b=>b[1])).toEqual(["Ready",...files.map(f=>f==="art/cover"?"cover.pdf":f==="art/cover.draft"?"cover.pdf":f.split("/").at(-1))]);
        if(files[0]==="art/cover.draft") expect.soft(after.map(b=>b[2])).toEqual([null,"application/pdf","image/png"]);
        expect.soft(after.filter(b=>b[3]).length).toBe(files.length);
        expect.soft(new Set(after.filter(b=>b[3]).map(b=>b[3])).size).toBe(files.length);
        if(verifyBytes){
          const ids=storedIds.get(key)!;
          expect.soft(after.filter((b,i)=>!isListCaption||b[0]!=="text"||i===0).map(b=>b[0])).toEqual(["text",...files.map(file=>file.endsWith(".png")?"image":"attachment")]);
          expect.soft(after.filter((b,i)=>!isListCaption||b[0]!=="text"||i===0).map(b=>b[2])).toEqual([null,...files.map(file=>file.endsWith(".png")?"image/png":"application/pdf")]);
          expect.soft(new Set(ids).size).toBe(files.length);
          for(const [index,file] of files.entries()){
            const artifactId=ids[index];
            if(!artifactId) continue;
            const {url}=await fixture.client.request("artifacts.download",{sessionKey:key,artifactId});
            const response=await fetch(new URL(url,fixture.connection.url.replace("ws:","http:")));
            const data=Buffer.from(await response.arrayBuffer());
            const byteMatch=data.equals(bytesFor(file));
            console.log("Reopened artifact",JSON.stringify({original,index,file,status:response.status,byteMatch}));
            expect.soft(response.status).toBe(200);
            expect.soft(byteMatch).toBe(true);
          }
        }
      }
    }
    expect(fixture.errors).toHaveLength(0);
  }finally{await fixture.close();}
 });
});
