#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$RUNNER_OS" == Linux && "$GITHUB_REPOSITORY" == grootbro/openclaw-contributions ]]
cd "$(git rev-parse --show-toplevel)"
fixture=src/cron/isolated-agent/delivery-dispatch.structured.test.ts
# Pin the fixture and stock handoff even if the proof is a separate shallow CI commit.
[[ $(git hash-object "$fixture") == d5855ad0a45d236cec95b9b4ca519994c9f6626e ]]
[[ $(git hash-object src/cron/isolated-agent/delivery-dispatch.ts) == 84dd20d67392488f28f5cdc0c79d887778b31bd6 ]]
[[ $(git hash-object src/cron/delivery.ts) == 662354129cea08715ff15dc2a50e7d49fcb2ed28 ]]
[[ $(git hash-object src/infra/outbound/deliver-queue-admission.ts) == cbdb541a03d596a8c2003737e51d923d1198fc23 ]]
proof=$(mktemp -d "$RUNNER_TEMP/cron-sandbox.XXXXXXXX")
cp "$fixture" "$proof/fixture.ts"
trap 'cp "$proof/fixture.ts" "$fixture"; rm -rf "$proof"' EXIT
export CRON_PROOF_RESULT="$proof/observations.jsonl" OPENCLAW_VITEST_RUNTIME=node OPENCLAW_VITEST_MAX_WORKERS=1
cat >>"$fixture" <<'TS'

it("diagnostic 235005 isolated cron with a sandbox-only report", async () => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { resolveSandboxWorkspaceLayoutPaths } = await import("../../agents/sandbox/shared.js");
  const { resolveSandboxedMediaSource } = await import("../../agents/sandbox-paths.js");
  const { parseReplyDirectives } = await import("../../auto-reply/reply/reply-directives.js");
  const record = (data: Record<string, unknown>) =>
    fs.appendFile(process.env.CRON_PROOF_RESULT!, JSON.stringify(data) + "\n");
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { common, send } = fixture();
    const params = notificationParams(common.deps);
    expect(params.job.sessionTarget).toBe("isolated");
    const sandbox = {
      mode: "all", backend: "docker", scope: "session", workspaceAccess: "none",
      workspaceRoot: state.statePath("sandboxes"), docker: { workdir: "/workspace" },
    } as const;
    params.cfgWithAgentDefaults = {
      ...params.cfgWithAgentDefaults,
      agents: { defaults: { workspace: state.workspaceDir, sandbox } },
    };
    const layout = resolveSandboxWorkspaceLayoutPaths({
      cfg: sandbox, rawSessionKey: params.runSessionKey,
      agentId: params.agentId, workspaceDir: state.workspaceDir,
    });
    expect(layout.workspaceSource).toBe("sandbox");
    const name = "cron-proof-235005.md";
    const containerPath = path.posix.join(sandbox.docker.workdir, name);
    const content = "# Synthetic sandbox report\n";
    const caption = "Synthetic notification";
    await fs.mkdir(layout.workspaceDir, { recursive: true });
    await fs.writeFile(path.join(layout.workspaceDir, name), content, { flag: "wx" });
    await expect(fs.stat(containerPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(state.workspaceDir, name))).rejects.toMatchObject({ code: "ENOENT" });
    const mapped = await resolveSandboxedMediaSource({
      media: containerPath, sandboxRoot: layout.workspaceDir,
      containerWorkdir: sandbox.docker.workdir,
    });
    expect(await fs.readFile(mapped, "utf8")).toBe(content);
    await record({ phase: "source", sandboxReadable: true, inHostWorkspace: false, atHostRootPath: false });

    const run = async (raw: string, started: number) => {
      const { text, mediaUrls } = parseReplyDirectives(raw);
      expect(text).toBe(caption);
      if (raw !== caption) expect(mediaUrls).toEqual([containerPath]);
      return dispatchCronDelivery({
        ...params, runStartedAt: started, summary: text, outputText: text,
        deliveryPayloads: [{ text, mediaUrls }],
      });
    };
    const plain = await run(caption, params.runStartedAt - 1);
    expect(plain.deliveryState.status).toBe("delivered");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]).toBe(caption);
    await record({ phase: "plain", delivered: true, adapterCalls: 1 });
    send.mockClear();

    const report = await run(caption + "\nMEDIA:" + containerPath, params.runStartedAt);
    const failure = report.deliveryError ?? "";
    const missing = /ENOENT|not[- ]found|no such file or directory|does not exist/i.test(failure);
    const denied = /not under an allowed directory|access denied|not allowed|EACCES|EPERM/i.test(failure);
    const named = failure.includes(name);
    const stateFailed = report.deliveryState.status === "not-delivered";
    await record({
      phase: "attachment", notDelivered: stateFailed, attempted: report.deliveryAttempted === true,
      adapterCalls: send.mock.calls.length, fileNotFound: missing, namedReport: named, denied,
    });
    expect(report.deliveryAttempted).toBe(true);
    expect(stateFailed).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(missing && !denied).toBe(true);
    expect(await fs.readFile(mapped, "utf8")).toBe(content);
    await record({ phase: "verified", reproduced: true });
  });
}, 90_000);
TS

status=0
pnpm test "$fixture" --maxWorkers=1 -t "diagnostic 235005" >"$proof/vitest.log" 2>&1 || status=$?
if [[ -s "$CRON_PROOF_RESULT" ]]; then
  cat "$CRON_PROOF_RESULT"
fi
if ((status != 0)); then
  grep -Eio 'test timed out|hook timed out|no test files found|cannot find module|cannot find package|syntaxerror|typeerror|referenceerror|assertionerror|out of memory|unexpected token|transform failed|permission denied|not allowed|not found|ENOENT|invalid option|unknown option' "$proof/vitest.log" | sort -u || true
  exit "$status"
fi
grep -Fxq '{"phase":"verified","reproduced":true}' "$CRON_PROOF_RESULT"
echo 'stock 103d58410664d4a9dcfb1e18b2965eec54640ff4 / isolated cron / local Matrix fixture / sandbox report missing before adapter'
