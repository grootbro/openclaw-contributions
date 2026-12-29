import { mkdir, writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { loadSessionEntry,loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { createChatFixture,sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it("preserves the two authorized sources of a v2026.12.22 text-only assistant message", {timeout:240_000}, async()=>{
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
    const home=join(process.env.RUNNER_TEMP!,"only-text-upgrade-test");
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
  expect(["release", "candidate"]).toContain(mode);
  const checkpoint = join(process.env.RUNNER_TEMP!, "upgrade-text-only.json");
  const scope = { sessionKey: "agent:main:dashboard:text-only-upgrade", agentId: "main" };
  const key = scope.sessionKey;
  const original = "Ready\nMEDIA:art/cover other/detail.png";
  const names = ["art/cover", "other/detail.png"];
  const joined = names.join(" ");
  const files = [...names, joined];
  const bytes = [
    Buffer.from("%PDF-1.4\n%synthetic report\n%%EOF"),
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a6sAAAAASUVORK5CYII=", "base64"),
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
  ];
  expect(new Set(bytes.map(b => b.toString("base64"))).size).toBe(3);
  const scopes = ["operator.sessions.read"];
  const email = "text-only-reader@example.test";
  let workspace = "";
  const fixture = createChatFixture("text-only-upgrade", {
    configure: cfg => {
      workspace = cfg.agents!.defaults!.workspace!;
      return {
        ...cfg,
        plugins: {slots: {memory: "none"}},
        tools: {profile: "minimal", codeMode: false, toolSearch: false},
        gateway: {
          ...cfg.gateway,
          auth: {...cfg.gateway?.auth, allowTailscale: true},
          roles: {
            default: "reader",
            definitions: {reader: {sessions: {others: "invited"}, agents: "*", scopes}},
          },
        },
      };
    },
    // A normal chat turn establishes the real session, author, message ID and timestamps.
    // Import only the old plain-text payload below, before any MEDIA directive is consumed.
    respond: async body => body.includes("conversationLabelSource") ? "Proof" : "Synthetic reply.",
  });

  const load = async () => {
    const sessionId = loadSessionEntry(scope)!.sessionId;
    const record = {...scope, sessionId};
    const rows = await loadTranscriptEvents(record);
    const replies = rows.filter(row => row.message?.role === "assistant");
    expect(replies).toHaveLength(1);
    return {record, rows, assistant: replies[0]};
  };

  const seedRelease = async () => {
    for (const [i, file] of files.entries()) {
      const path = join(workspace, file);
      await mkdir(dirname(path), {recursive: true});
      await writeFile(path, bytes[i]);
    }
    await fixture.client.request("sessions.create", {key, agentId: scope.agentId});
    await sendChatAndWait(fixture.client, key, "Please confirm.", 60_000);
    const {record, rows, assistant} = await load();
    const {replaceTranscriptEvents} = await import("../config/sessions/session-accessor.sqlite-transcript-write.test-support.js");
    const {timestamp, model, provider, api} = assistant.message;
    const legacy = {
      role: "assistant", timestamp, model, provider, api, stopReason: "stop",
      content: [{type: "text", text: original}],
    };
    await replaceTranscriptEvents(record, rows.map(row =>
      row.id === assistant.id ? {...row, message: legacy} : row,
    ));
    const {ensureCanonicalUserProfileForEmail} = await import("../state/user-profile-writes.js");
    const {addSessionMember} = await import("../config/sessions/session-sharing-store.js");
    const {GATEWAY_OWNER_PROFILE_ID} = await import("../../packages/gateway-protocol/src/schema/users.js");
    const reader = await ensureCanonicalUserProfileForEmail(email);
    expect(reader.id).not.toEqual(GATEWAY_OWNER_PROFILE_ID);
    await addSessionMember(record, {identityId: reader.id, addedBy: GATEWAY_OWNER_PROFILE_ID});
    await writeFile(checkpoint, JSON.stringify({
      sessionId: record.sessionId, messageId: assistant.id, memberId: reader.id,
    }), {mode: 0o600});
    console.log("v2026.12.22 seeded a text-only historical fixture, with no managed file copies.");
  };

  const issueMemberToken = async (memberId: string, stage: string) => {
    // Follow http-auth-utils.paired-device.test.ts with a synthetic personal device.
    // Approval is local to this isolated test home. No network identity provider is used.
    const {getRuntimeConfig} = await import("../config/io.js");
    const {requestDevicePairing} = await import("../infra/device-pairing.js");
    const {approveDevicePairing} = await import("../infra/device-pairing-approval.js");
    const {ensureDeviceToken} = await import("../infra/device-pairing-tokens.js");
    const {captureGatewayAuthPolicy} = await import("./auth-policy.js");
    const {deviceAuthTokenForWire} = await import("../infra/device-pairing-token-utils.js");
    const {authorizeOperatorScopesForMethod} = await import("./method-scopes.js");
    const deviceId = "reader-" + stage;
    const role = "operator";
    const requested = await requestDevicePairing({
      deviceId, publicKey: "test-public-key-" + stage, role, scopes,
      clientId: "openclaw-control-ui", clientMode: "webchat",
    });
    const approved = await approveDevicePairing(requested.request.requestId, {callerScopes: ["operator.admin"]});
    expect(approved?.status).toBe("approved");
    const issued = await ensureDeviceToken({
      deviceId, role, scopes,
      person: {
        profileId: memberId, deviceScopes: scopes,
        authPolicy: captureGatewayAuthPolicy(getRuntimeConfig(), {
          role, authMethod: "tailscale", verifiedIdentity: email,
        }),
      },
    });
    expect(issued?.person?.profileId).toBe(memberId);
    expect(authorizeOperatorScopesForMethod("chat.message.get", issued!.scopes).allowed).toBe(true);
    expect(authorizeOperatorScopesForMethod("assistant.media.get", issued!.scopes).allowed).toBe(false);
    return deviceAuthTokenForWire(issued!);
  };

  const inspect = async (stage: "release" | "upgraded" | "restarted") => {
    const {readPersistedMediaFacts} = await import("../media/media-facts.js");
    const {readSessionMembersInWorker} = await import("../config/sessions/session-sharing-store.js");
    const {normalizeMessage} = await import("../../ui/src/lib/chat/message-normalizer.ts");
    const saved = JSON.parse(await readFile(checkpoint, "utf8"));
    const {record, assistant} = await load();
    expect(record.sessionId).toBe(saved.sessionId);
    expect(assistant.id).toBe(saved.messageId);
    const msg = assistant.message;
    expect(msg.content).toEqual([{type: "text", text: original}]);
    expect(msg.openclawDisplayContent).toBeUndefined();
    expect(msg.openclawDelivery).toBeUndefined();
    expect(readPersistedMediaFacts(msg) ?? []).toEqual([]);
    const {members} = await readSessionMembersInWorker(record);
    expect(members.some(item => item.identityId === saved.memberId)).toBe(true);
    for (const [i, file] of files.entries()) {
      expect(await readFile(join(workspace, file))).toEqual(bytes[i]);
    }
    const {messages} = await fixture.client.request("chat.history", {sessionKey: key, limit: 20});
    const replies = messages.filter(m => m.role === "assistant");
    expect(replies).toHaveLength(1);
    const messageId = replies[0].__openclaw?.id;
    expect(messageId).toBe(saved.messageId);
    const ui = normalizeMessage(replies[0]);
    const labels = ui.content.map(b => b.type === "attachment" ? b.attachment.url : b.type === "text" ? b.text : b.type);
    console.log(stage, "same text-only session/message, no media facts, history through Control UI normalizer", JSON.stringify(labels));
    expect.soft(labels).toEqual(["Ready", ...names]);

    const memberToken = await issueMemberToken(saved.memberId, stage);
    const read = async (source: string, token: string, scoped: boolean, status: number) => {
      const base = fixture.connection.url.replace("ws:", "http:");
      const url = new URL("/__openclaw__/assistant-media", base);
      url.search = new URLSearchParams({source, sessionKey: key, ...(scoped ? {messageId} : {})}).toString();
      const res = await fetch(url, {headers: {Authorization: "Bearer " + token}, redirect: "error"});
      const data = Buffer.from(await res.arrayBuffer());
      const matches = data.equals(bytes[files.indexOf(source)]);
      const actor = token === memberToken ? "invited reader" : "owner";
      console.log(stage, actor, scoped ? "message" : "standalone", source, res.status, "matches file", matches);
      expect.soft(res.status, stage + " " + actor + " " + source).toBe(status);
      expect.soft(matches, stage + " file identity " + source).toBe(status === 200);
      if (status !== 200) {
        expect.soft(bytes.some(buf => data.includes(buf)), "no fixture bytes in denied response").toBe(false);
      }
    };
    // Positive control: the third file exists and can be served to the owner.
    await read(joined, fixture.connection.token, false, 200);
    await read(names[0], memberToken, false, 403);
    await read(names[0], memberToken, true, 200);
    await read(names[1], memberToken, true, 200);
    await read(joined, memberToken, true, 404);
  };

  try {
    await fixture.start();
    if (mode === "release") {
      await seedRelease();
      await fixture.restart();
      await inspect("release");
    } else {
      await inspect("upgraded");
      await fixture.restart();
      await inspect("restarted");
      expect(fixture.requests).toHaveLength(0);
    }
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
 });
});
