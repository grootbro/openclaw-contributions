#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$RUNNER_OS" == Linux && "$GITHUB_REPOSITORY" == grootbro/openclaw-contributions ]]
cd "$(git rev-parse --show-toplevel)"
fixture=src/agents/openclaw-tools.message-availability.test.ts
[[ $(git hash-object "$fixture") == cec2f019bc783cf01acb485d34d6ffb8bdee96ce ]]
[[ $(git hash-object src/agents/tools-effective-inventory.ts) == a33c7676e876416ce037d3a67eca5c18875e959f ]]
[[ $(git hash-object src/agents/agent-tools.assembly.ts) == fb31a577624222b109cbd0739c3200aa8434c138 ]]
[[ $(git hash-object extensions/telegram/src/channel-actions.ts) == 225ebde3b22db0beb2c651c9d20bd345855851e3 ]]
proof=$(mktemp -d "$RUNNER_TEMP/message-preview.XXXXXXXX")
cp "$fixture" "$proof/fixture.ts"
trap 'cp "$proof/fixture.ts" "$fixture"; rm -rf "$proof"' EXIT
export TOOL_PROOF_RESULT="$proof/observations.jsonl" TOOL_PROOF_ROOT="$proof" OPENCLAW_VITEST_RUNTIME=node OPENCLAW_VITEST_MAX_WORKERS=1
cat >>"$fixture" <<'TS'

it.each([
  { id: "telegram-main", expected: "available" },
  { id: "telegram-dm", expected: "available", direct: true },
  { id: "telegram-both", expected: "available", global: true },
  { id: "no-registered-route", expected: "unavailable", unregistered: true },
  { id: "explicit-sandbox-deny", expected: "excluded", denied: true },
])("diagnostic 235005 message preview $id", async (testCase) => {
  const fs = await import("node:fs/promises");
  const { telegramPlugin } = await import("../../extensions/telegram/src/channel.js");
  const { resolveSessionToolPreviewSandboxPolicy } = await import("./tools-effective-sandbox-policy.js");
  const { isToolAllowed } = await import("./sandbox/tool-policy.js");
  const { resolveEffectiveToolInventory } = await import("./tools-effective-inventory.js");
  const { id, expected, direct, global, unregistered, denied } = testCase;
  const workspaceDir = process.env.TOOL_PROOF_ROOT! + "/" + id;
  await fs.mkdir(workspaceDir, { recursive: true });
  const allow = ["message"];
  const cfg: OpenClawConfig = {
    agents: {
      defaults: { workspace: workspaceDir,
        sandbox: { mode: "all", backend: "docker", scope: "session", workspaceAccess: "none" } },
      entries: { main: { tools: { alsoAllow: allow,
        sandbox: { tools: { allow, ...(denied ? { deny: ["message"] } : {}) } } } } },
    },
    tools: { profile: "minimal", ...(global ? { alsoAllow: allow } : {}) },
    channels: { telegram: { enabled: true, botToken: "dummy-offline", actions: { sendMessage: true } } },
    session: { store: workspaceDir + "/sessions.json" },
  };
  setRuntimeConfigSnapshot(cfg);
  setActivePluginRegistry(createTestRegistry(unregistered ? [] : [
    { pluginId: "telegram", source: "test", plugin: telegramPlugin, origin: "bundled" },
  ]));
  const sessionKey = direct ? "agent:main:telegram:direct:123456" : "agent:main:main";
  const sandboxToolPolicy = await resolveSessionToolPreviewSandboxPolicy({
    cfg, agentId: "main", sessionKey, sessionEntry: undefined,
  });
  expect(sandboxToolPolicy).toBeDefined();
  const sandboxAllows = isToolAllowed(sandboxToolPolicy!, "message");
  const declaresSend = telegramPlugin.actions?.describeMessageTool?.({
    cfg, accountId: "default",
  })?.actions?.includes("send");
  let discovered: boolean | null = null;
  const params = {
    cfg, agentId: "main", sessionKey, workspaceDir, agentDir: workspaceDir,
    sandboxToolPolicy, modelApi: null,
    ...(direct ? { messageProvider: "telegram", accountId: "default", currentChannelId: "123456" } : {}),
    onMessageToolAvailability: (value: boolean) => { discovered = value; },
  };
  const result = await resolveEffectiveToolInventory(params);
  const row = result.toolAccess?.tools.find((tool) => tool.id === "message");
  const listed = result.groups.some((group) => group.tools.some((tool) => tool.id === "message"));
  await fs.appendFile(process.env.TOOL_PROOF_RESULT!, JSON.stringify({
    id, sandboxAllows, declaresSend, discovered, listed, status: row?.status,
    reasons: row?.reasons.map(({ kind, label }) => ({ kind, label })),
  }) + "\n");
  expect(declaresSend).toBe(true);
  expect(sandboxAllows).toBe(!denied);
  expect(row?.status).toBe(expected);
  expect(listed).toBe(expected === "available");
  if (unregistered) {
    expect(discovered).toBe(false);
    expect(row?.reasons).toEqual([{ kind: "runtime", label: "Not included in the session preview" }]);
  } else if (!denied) {
    expect(discovered).toBe(true);
  }
}, 90_000);
TS
status=0
pnpm test "$fixture" --maxWorkers=1 -t "diagnostic 235005" >"$proof/vitest.log" 2>&1 || status=$?
if [[ -f "$TOOL_PROOF_RESULT" ]]; then cat "$TOOL_PROOF_RESULT"; fi
if ((status != 0)); then
  grep -Ei 'test timed out|hook timed out|no test files found|cannot find module|cannot find package|syntaxerror|typeerror|referenceerror|assertionerror|out of memory|unexpected token|transform failed|permission denied|not allowed|not found|ENOENT|invalid option|unknown option|error:|expected:|received:' "$proof/vitest.log" | head -25 | cut -c1-220 || true
  exit "$status"
fi
[[ $(wc -l <"$TOOL_PROOF_RESULT") -eq 5 ]]
echo 'Telegram plugin / offline credentials / session preview only / no model, Docker or delivery calls'
