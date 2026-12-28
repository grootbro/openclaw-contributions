import { mkdir, writeFile, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { loadSessionEntry,loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { createChatFixture,sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it("opens the original v2026.12.18 chat and its stored files", {timeout:240_000}, async()=>{
 await withOpenClawTestState(kernelGatewayTestStateOptions("media-upgrade"),async()=>{
  const mode=process.env.PROOF_MODE;
  const checkpoint=join(process.env.RUNNER_TEMP!,"media-record.json");
  const key="agent:main:dashboard:workspace-upgrade";
  const original="Ready\nMEDIA:art/cover other/detail.png";
  const names=["art/cover","other/detail.png"];
  const bytes=[Buffer.from("%PDF-1.4\n%synthetic report\n%%EOF"),Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a6sAAAAASUVORK5CYII=","base64")];
  let workspace="";
  const fixture=createChatFixture("workspace-upgrade",{
    configure:cfg=>{
      workspace=cfg.agents!.defaults!.workspace!;
      return {...cfg,plugins:{slots:{memory:"none"}},tools:{profile:"minimal",codeMode:false,toolSearch:false}};
    },
    respond:async body=>body.includes("conversationLabelSource")?"Proof":original,
  });
  const inspect=async(stage:string)=>{
    const scope={sessionKey:key,agentId:"main"};
    const sessionId=loadSessionEntry(scope)!.sessionId;
    const rows=await loadTranscriptEvents({...scope,sessionId});
    const assistant=rows.filter(row=>row.message?.role==="assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0].message.content[0].text).toBe(original);
    expect(assistant[0].message.openclawDelivery.mediaUrls).toEqual(names);
    const {messages}=await fixture.client.request("chat.history",{sessionKey:key,limit:20});
    const replies=messages.filter(m=>m.role==="assistant");
    expect(replies).toHaveLength(1);
    const content=replies[0].content;
    expect(content.map(b=>b.text??b.attachment?.label??b.alt)).toEqual(["Ready","cover.pdf","detail.png"]);
    const ids=content.slice(1).map(b=>b.artifactId??b.attachment?.artifactId);
    expect(new Set(ids).size).toBe(2);
    const result={sessionId,id:assistant[0].id,ids};
    console.log(stage,"original record",JSON.stringify({raw:original,mediaUrls:names}),"chat.history",JSON.stringify(content.map(b=>[b.type,b.text??b.attachment?.label??b.alt,(b.artifactId??b.attachment?.artifactId??"").slice(-12)])));
    if(mode==="release"){
      await writeFile(checkpoint,JSON.stringify(result));
      return;
    }
    expect(result).toEqual(JSON.parse(await readFile(checkpoint,"utf8")));
    for(const [index,artifactId] of ids.entries()){
      const {url}=await fixture.client.request("artifacts.download",{sessionKey:key,artifactId});
      const response=await fetch(new URL(url,fixture.connection.url.replace("ws:","http:")));
      const data=Buffer.from(await response.arrayBuffer());
      console.log(stage,"artifacts.download",names[index],"status",response.status,"bytes",data.length,"matches original",data.equals(bytes[index]));
      expect.soft(response.status).toBe(200);
      expect.soft(data.equals(bytes[index])).toBe(true);
    }
  };
  try{
    await fixture.start();
    if(mode==="release"){
      for(const [i,file] of names.entries()){
        await mkdir(join(workspace,file.split("/")[0]),{recursive:true});
        await writeFile(join(workspace,file),bytes[i]);
      }
      await fixture.client.request("sessions.create",{key,agentId:"main"});
      await sendChatAndWait(fixture.client,key,"Please send both documents.",60000);
      console.log("v2026.12.18 chat.send completed");
      await inspect("release");
      for(const file of names)await unlink(join(workspace,file));
      console.log("Deleted both workspace sources before upgrade.");
    }else{
      for(const file of names)await expect(readFile(join(workspace,file))).rejects.toMatchObject({code:"ENOENT"});
      await inspect("upgraded");
      await fixture.restart();
      await inspect("restarted");
      expect(fixture.requests).toHaveLength(0);
    }
  }finally{await fixture.close();}
 });
});
