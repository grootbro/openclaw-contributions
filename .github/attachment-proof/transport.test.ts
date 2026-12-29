// Proof-only test. Install as src/gateway/server-methods/send.relative-media.transport.integration.test.ts.
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, request } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, expect, it } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { deliverCompletionDirect } from "../../agents/subagents/announce/subagent-announce-completion-delivery.js";
import type { AgentToolGatewayRequestCaller } from "../../agents/tools/in-process-gateway.js";
import { runSessionsSendA2AFlow } from "../../agents/tools/sessions-send-tool.a2a.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildOutboundMediaLoadOptions } from "../../media/load-options.js";
import { loadWebMedia } from "../../media/web-media.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { createChannelTestPluginBase, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { readInProcessSessionDeliveryGeneration } from "../in-process-session-delivery.js";
import { sendHandlers } from "./send.js";
import { makeContext } from "./send.test-support.js";

const channel = "prooftransport";
const agentId = "main";
const sessionKey = "agent:main:prooftransport:channel:room";
const text = "Ready\nMEDIA:art/cover.draft other/detail.png";

// The recipient reads only HTTP requests. It never opens a file or interprets the source URLs.
async function openRecipient() {
  const inbox: Array<{ to: string; caption: string; bytes: Buffer }> = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/inbox") {
      res.writeHead(404).end();
      return;
    }
    const bytes = await buffer(req);
    inbox.push({
      to: String(req.headers["x-recipient"]),
      caption: decodeURIComponent(String(req.headers["x-caption"] ?? "")),
      bytes,
    });
    res.writeHead(201, { "content-type": "text/plain" }).end("received-" + inbox.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback port");
  return {
    inbox,
    port: address.port,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

// A local channel performs one upload per outbound call. It never interprets MEDIA or splits text.
function httpChannel(port: number): ChannelPlugin {
  const upload = async (to: string, caption: string, bytes: Buffer) => {
    const req = request({
      hostname: "127.0.0.1", port, method: "POST", path: "/inbox",
      signal: AbortSignal.timeout(10_000),
      headers: { "x-recipient": to, "x-caption": encodeURIComponent(caption), "content-length": bytes.length },
    });
    const received = once(req, "response");
    req.end(bytes);
    const [response] = await received;
    const id = (await buffer(response)).toString("utf8");
    if (response.statusCode !== 201) throw new Error("Local recipient refused the upload");
    return { channel, messageId: id };
  };
  return {
    ...createChannelTestPluginBase({ id: channel, capabilities: { chatTypes: ["direct", "channel"] } }),
    messaging: {
      targetResolver: { looksLikeId: () => true },
      resolveSessionTarget: ({ kind, id }) => kind + ":" + id,
    },
    outbound: {
      deliveryMode: "direct",
      sendText: ({ to, text }) => upload(to, text, Buffer.alloc(0)),
      async sendMedia({ to, text, mediaUrl, mediaAccess }) {
        if (!mediaUrl || !mediaAccess?.localRoots?.length) throw new Error("Missing authorized media");
        const media = await loadWebMedia(mediaUrl, buildOutboundMediaLoadOptions({
          mediaAccess, optimizeImages: false, maxBytes: 1024 * 1024,
        }));
        return await upload(to, text, media.buffer);
      },
    },
  };
}

afterEach(() => resetPluginRuntimeStateForTest());

for (const route of ["direct-completion", "same-session-no-requester-origin"]) {
  it("delivers both files and one caption over HTTP from " + route, { timeout: 120_000 }, async () => {
    await withOpenClawTestState({ prefix: "local-media-inbox-" }, async (state) => {
      const storePath = path.join(state.agentDir(), "openclaw-agent.sqlite");
      const cfg: OpenClawConfig = {
        agents: { defaults: { workspace: state.workspaceDir, sandbox: { mode: "off" } } },
        session: { store: storePath },
        channels: { [channel]: { enabled: true } },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg, cfg);
      const cover = Buffer.from("%PDF-1.4\n%cover\n%%EOF");
      const detail = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
      await fs.mkdir(path.join(state.workspaceDir, "art"));
      await fs.mkdir(path.join(state.workspaceDir, "other"));
      await fs.writeFile(path.join(state.workspaceDir, "art/cover.draft"), cover);
      await fs.writeFile(path.join(state.workspaceDir, "other/detail.png"), detail);
      const joined=path.join(state.workspaceDir, "art/cover.draft other/detail.png");
      await fs.mkdir(path.dirname(joined),{recursive:true});
      await fs.writeFile(joined,createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 }));
      const recipient = await openRecipient();
      try {
        const plugin = httpChannel(recipient.port);
        setActivePluginRegistry(createTestRegistry([{ pluginId: channel, source: "test", plugin }]));
        if (route === "direct-completion") {
          const result = await deliverCompletionDirect({
            cfg, requesterAgentId: agentId, requesterSessionKey: "agent:main:main",
            directIdempotencyKey: "proof-direct-media",
            deliveryTarget: { deliver: true, channel, to: "dm:guest" },
            agentResult: { payloads: [{ text }] },
          });
          expect(result).toMatchObject({ delivered: true, path: "direct" });
        } else {
          const generation = chatRef({ agentId, sessionKey, storePath });
          await upsertSessionEntryCore(generation, {
            sessionId: "local-transport-session", updatedAt: Date.now(), chatType: "channel",
          });
          const context = makeContext(() => cfg);
          const responses: Array<{ ok: boolean; code?: string }> = [];
          // Keep the original RPC object, including its process-local delivery generation.
          // Route straight to Gateway send, without an RPC mock or a file-path substitution.
          const callGateway: AgentToolGatewayRequestCaller = async <T,>(
            { method, params }: Parameters<AgentToolGatewayRequestCaller>[0],
          ) => {
            if (method !== "send") throw new Error("Unexpected Gateway method");
            expect(readInProcessSessionDeliveryGeneration(params)).toEqual(generation);
            let reply: unknown;
            await sendHandlers.send!({
              req: { type: "req", method, id: "proof-same-session" },
              params: params as never, context, client: null, isWebchatConnect: () => false,
              respond(ok, payload, error) {
                responses.push({ ok, code: error?.code });
                reply = payload;
              },
            });
            if (!responses.at(-1)?.ok) throw new Error("Gateway send failed");
            return reply as T;
          };
          await runSessionsSendA2AFlow({
            callGateway, targetSessionKey: sessionKey, displayKey: sessionKey, targetAgentId: agentId,
            requesterSessionKey: sessionKey, requesterChannel: channel, requesterDeliveryGeneration: generation,
            runId: "proof-session-media", replyTimeoutMs: 10_000,
            reply: { status: "ok", replyText: text, terminalReply: { disposition: "visible", text } },
          });
          expect(responses).toEqual([{ ok: true, code: undefined }]);
        }
        const to = route === "direct-completion" ? "dm:guest" : "channel:room";
        const deliveries = recipient.inbox.map(({ to, caption, bytes }) => ({
          to, caption, file: bytes.equals(cover) ? "cover" : bytes.equals(detail) ? "detail" : "unexpected",
        }));
        expect(deliveries).toEqual([
          { to, caption: "Ready", file: "cover" },
          { to, caption: "", file: "detail" },
        ]);
        const evidence = JSON.stringify({
          route, transport: "loopback-http", count: deliveries.length, bytesEqual: true,
          order: deliveries.map(d => d.file), captions: deliveries.map(d => d.caption),
        });
        console.log("RECEIVED", evidence);
        if (process.env.RUNNER_TEMP) {
          await fs.appendFile(path.join(process.env.RUNNER_TEMP, "media-transport-209571.jsonl"), evidence + "\n");
        }
      } finally {
        await recipient.close();
      }
    });
  });
}
