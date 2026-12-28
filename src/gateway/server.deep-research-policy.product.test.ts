import { resolve } from "node:path";
import { setTestEnvValue,deleteTestEnvValue } from "../test-utils/env.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it("accepts an ordinary chat under the Deep Research action list and enforces its boundaries", {timeout: 240_000}, async () => {
  await withOpenClawTestState(kernelGatewayTestStateOptions("research-225044"), async () => {
    const allow = ["web_fetch","deep_research"];
    const actions = ["start","status","capabilities"];
    const calls = [undefined, {action:"capabilities"}, {action:"cancel",jobId:"synthetic"}, {action:"start"}];
    let phase = 0;
    let seen = false;
    let issued = false;
    let result = "";
    const fixture = createChatFixture("dr-policy", {
      configure: cfg => {
        deleteTestEnvValue("OPENCLAW_DISABLE_BUNDLED_PLUGINS");
        setTestEnvValue("OPENCLAW_BUNDLED_PLUGINS_DIR", resolve("extensions"));
        setTestEnvValue("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR","1");
        return ({
        ...cfg,
        plugins: {slots:{memory:"none"},enabled:true,allow:["deep-research"],entries:{"deep-research":{enabled:true}}},
        agents: {...cfg.agents,entries:{main:{tools:{allow}}}},
        tools:{allow, codeMode:false, toolSearch:false,gatewayPolicy:{allow,actions:{deep_research:actions}}},
      });},
      respond: async (body, _id, response) => {
        if(body.includes("conversationLabelSource")) return "Research proof";
        const request=JSON.parse(body);
        console.log("wire tool count",request.tools?.length,"includes research",JSON.stringify(request.tools??[]).includes("deep_research"));
        const research=request.tools?.find((tool:{name:string})=>tool.name==="deep_research");
        if (research) {
          seen=true;
          expect([...research.parameters.properties.action.enum].sort()).toEqual([...actions].sort());
        }
        const args=calls[phase];
        if (args && !issued) {
          issued=true;
          writeToolCall(response, "deep_research",args);
          return undefined;
        }
        const output=request.input?.findLast?.((item:{type:string})=>item.type==="function_call_output")?.output;
        if (output) result=JSON.stringify(output);
        return "Fixture reply complete.";
      }
    });
    try {
      await fixture.start();
      for (phase=0;phase<calls.length;phase++) {
        seen=issued=false;
        result="";
        const {key}=await fixture.client.request<{key:string}>("sessions.create",{agentId:"main"});
        const {runId}=await fixture.client.request<{runId:string}>("chat.send",{sessionKey:key,message:"Answer this ordinary chat question.",deliver:false,idempotencyKey:randomUUID()});
        const end=await fixture.client.request<{status:string,error?:string,terminalReply?:{text?:string}}>("agent.wait",{runId,timeoutMs:45000},{timeoutMs:50000});
        console.log("phase",phase,"status",end.status,"research offered",seen,"provider calls",fixture.requests.length,"schema refusal",end.error?.includes("top-level string action"));
        if (process.env.PROOF_MODE==="base") {
          expect(end.status).toBe("error");
          expect(end.error).toContain("couldn't finish this reply");
          expect(end.error).not.toContain("top-level string action");
          expect(seen).toBe(false);
          return;
        }
        expect(fixture.errors).toHaveLength(0);
        expect(end.status,end.error).toBe("ok");
        expect(end.terminalReply?.text).toContain("Fixture reply complete.");
        expect(seen).toBe(true);
        if(phase===1) expect(result.includes("isolated-agent-runtime"),"capabilities reached the plugin").toBe(true);
        if(phase===2) expect(/denies|denied|not allowed|must be equal|must be one of|not permitted|invalid.+action|must be a valid enum|Invalid arguments|invalid.*value/i.test(result),"cancel rejected").toBe(true);
        if(phase===3) expect(result.includes("Invalid research data"),"incomplete start rejected").toBe(true);
      }
    } finally {await fixture.close();}
  });
});
