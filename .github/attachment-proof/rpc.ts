import { expect, test } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { writeConfigFile } from "../config/config.js";
import { installGatewayTestHooks, rpcReq, startConnectedServerWithClient } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

test("tools.effective explains a permitted message tool with no supported action", async () => {
  await writeConfigFile({
    agents: {
      defaults: { model: { primary: "openai/inventory-preview-fixture" } },
      entries: { main: {tools: {alsoAllow: ["message"]}} },
    },
    tools: { profile: "minimal" },
    plugins: { enabled: false },
  });
  const { ws, server, envSnapshot } = await startConnectedServerWithClient();
  try {
    const key="agent:main:message-preview";
    const created=await rpcReq(ws,"sessions.create",{key});
    expect(created.ok, JSON.stringify(created.error)).toBe(true);
    for (let i=0;i<2;i++) {
      const response=await rpcReq(ws,"tools.effective",{sessionKey:key});
      expect(response.ok,JSON.stringify(response.error)).toBe(true);
      const row=response.payload?.toolAccess?.tools.find(tool=>tool.id==="message");
      const listed=response.payload?.groups.some(group=>group.tools.some(tool=>tool.id==="message"));
      console.log("tools.effective",JSON.stringify({row,listed,iteration:i}));
      expect(listed).toBe(false);
      expect(row).toEqual({id:"message",status:"unavailable",reasons:[{kind:"runtime",label: process.env.EXPECTED_LABEL}]});
    }
  } finally {
    await runQaGatewayFixture(async()=>{ws.close();await server.close();},()=>{envSnapshot.restore();});
  }
},120_000);
