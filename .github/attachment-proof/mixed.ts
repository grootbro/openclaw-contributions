import { mkdir, writeFile, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { loadSessionEntry,loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { createChatFixture,sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it("opens the original v2026.12.23 chat and its stored files", {timeout:240_000}, async()=>{
 await withOpenClawTestState(kernelGatewayTestStateOptions("media-upgrade"),async()=>{
  const mode=process.env.PROOF_MODE;
  if(mode==="candidate"){
    const {withMaintenance}=await import("../commands/doctor-schema-migrations.test-support.js");
    const {preflightOpenClawDatabaseSchemas}=await import("../state/openclaw-database-preflight.js");
    const {prepareDoctorDatabaseMigrations}=await import("../commands/doctor-schema-migrations.js");
    const {resolveOpenClawStateSqlitePath}=await import("../state/openclaw-state-db.paths.js");
    const {closeOpenClawStateDatabaseAsync}=await import("../state/openclaw-state-db.js");
    const {closeOpenClawAgentDatabasesAsync}=await import("../state/openclaw-agent-db.js");
    const {setTestEnvValue}=await import("../test-utils/env.js");
    const home=join(process.env.RUNNER_TEMP!,"only-media-upgrade-test");
    const dir=join(home,".openclaw");
    setTestEnvValue("HOME",home);
    setTestEnvValue("OPENCLAW_STATE_DIR",dir);
    setTestEnvValue("OPENCLAW_CONFIG_PATH",join(dir,"openclaw.json"));
    const env={...process.env};
    const path=join(dir,"agents","main","agent","openclaw-agent.sqlite");
    const targets=[{agentId:"main",path}];
    const dbParams={env,configuredAgentDatabaseTargets:targets,verifyCurrentSchemaShape:true};
    const preflight=await preflightOpenClawDatabaseSchemas(dbParams);
    const pending=preflight.pendingMigrations??[];
    console.log("Doctor preflight",pending.map(m=>[m.kind,m.foundVersion,m.supportedVersion]));
    if (pending.length) {
    const result=await withMaintenance(()=>prepareDoctorDatabaseMigrations({
      env, pendingDatabasePaths:pending.map(m=>m.path), pendingMigrations:pending,
      databasePaths:[path,resolveOpenClawStateSqlitePath(env)],
      agentDatabaseTargets:[{agentId:"main",path,realPath:path,source:"disk"}],
    }));
    console.log("Doctor version migrations",result.versionMigrations?.map(m=>[m.kind,m.foundVersion,m.supportedVersion]),"warnings",result.warnings.length);
    expect(result.warnings).toEqual([]);
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    }
    const current=await preflightOpenClawDatabaseSchemas(dbParams);
    expect(current.pendingMigrations??[]).toHaveLength(0);
  }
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
    const msg=assistant[0].message;
    console.log(stage,"storage","inline",msg.content.map(b=>b.type), "display",msg.openclawDisplayContent?.map(b=>b.type)??[], "saved file count",msg.openclawDelivery.mediaUrls.length);
    if (mode==="candidate"){
      expect(msg.content.map(b=>b.type)).toEqual(["text","attachment","image"]);
      expect(msg.openclawDisplayContent).toBeUndefined();
    }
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
      const {replaceTranscriptEvents}=await import("../config/sessions/session-accessor.sqlite-transcript-write.test-support.js");
      const {openclawDisplayContent:display,...stored}=msg;
      const inline=[...stored.content, ...display.filter(b=>b.type!=="text")];
      expect(inline.map(b=>b.type)).toEqual(["text","attachment","image"]);
      const mixed={...stored, content:inline};
      await replaceTranscriptEvents({...scope,sessionId},rows.map(row=>row.id===assistant[0].id ? {...row,message:mixed} : row));
      const saved=(await loadTranscriptEvents({...scope,sessionId})).find(row=>row.id===assistant[0].id).message;
      expect(saved.openclawDisplayContent).toBeUndefined();
      expect(saved.openclawDelivery.mediaUrls).toEqual(names);
      expect(saved.content.map(b=>b.type)).toEqual(["text","attachment","image"]);
      console.log("v2026.12.23 mixed-content fixture saved",saved.content.map(b=>b.type),"same artifact IDs",JSON.stringify(ids.map(id=>id.slice(-12))),"saved sources",saved.openclawDelivery.mediaUrls);
      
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
      console.log("v2026.12.23 chat.send completed");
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
