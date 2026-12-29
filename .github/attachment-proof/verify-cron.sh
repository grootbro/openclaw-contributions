#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux && "${GITHUB_REPOSITORY:-}" == grootbro/openclaw-contributions ]]
cd "$(git rev-parse --show-toplevel)"

# The fork-only verification commit may sit on top of upstream bac888fc.
base=src/cron/isolated-agent
fixture="$base/delivery-dispatch.sandbox-media.test.ts"
structured="$base/delivery-dispatch.structured.test.ts"
check_blob() {
  [[ "$(git hash-object "$1")" == "$2" ]] || { echo "Unexpected upstream contents in $1" >&2; exit 1; }
}
check_blob "$fixture" 80461b7f3bf27c50600a1fa4e8264fb31dd7ee01
check_blob "$structured" d5855ad0a45d236cec95b9b4ca519994c9f6626e
check_blob "$base/delivery-dispatch.ts" 5afd2c5338a4935d2cbd9471792c5feceaf4d25e
check_blob "$base/delivery-sandbox-media.runtime.ts" f3843e2c6e36aa70acaccda4995aea1ed0b089b7
check_blob "$base/delivery-dispatch.test-fixtures.ts" 768912e4f204d87532b2c3e16581475c8ab7d482
check_blob src/cron/delivery.ts 662354129cea08715ff15dc2a50e7d49fcb2ed28
check_blob src/infra/outbound/deliver-queue-admission.ts cbdb541a03d596a8c2003737e51d923d1198fc23

proof=$(mktemp -d "$RUNNER_TEMP/cron-sandbox.XXXXXXXX")
cp "$fixture" "$proof/fixture.ts"
trap 'cp "$proof/fixture.ts" "$fixture"; rm -rf "$proof"' EXIT
export CRON_PROOF_RESULT="$proof/observations.jsonl" OPENCLAW_VITEST_RUNTIME=node OPENCLAW_VITEST_MAX_WORKERS=1

# Keep all upstream tests. Reuse their provisioning stub and outbound plugin,
# then repeat the earlier diagnostic with a parsed directive and an in-send read.
cat >>"$fixture" <<'TS'

it("235005: reads the sandbox-only Markdown bytes at the Matrix sender boundary", async () => {
  const { resolveSandboxWorkspaceLayoutPaths } = await import("../../agents/sandbox/shared.js");
  const { parseReplyDirectives } = await import("../../auto-reply/reply/reply-directives.js");
  const record = (data: Record<string, unknown>) =>
    fs.appendFile(process.env.CRON_PROOF_RESULT!, JSON.stringify(data) + "\n");
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    installQueueTestPlugin();
    const params = makeBaseParams({ runSessionKey: "agent:main:cron:test-job:run:proof235005" });
    expect(params.job.sessionTarget).toBe("isolated");
    const cfg = {
      mode: "all", backend: "docker", scope: "session", workspaceAccess: "none",
      workspaceRoot: state.statePath("sandboxes"), docker: { workdir: "/workspace" },
    } as const;
    const workspaceDir = state.path("agent-workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    const layout = resolveSandboxWorkspaceLayoutPaths({
      cfg, rawSessionKey: params.runSessionKey, agentId: params.agentId, workspaceDir,
    });
    expect(layout.workspaceSource).toBe("sandbox");
    sandbox.root = layout.workspaceDir;
    sandbox.sessionKeys = [];
    const name = "cron-proof-235005.md";
    const containerPath = path.posix.join(cfg.docker.workdir, name);
    const expected = Buffer.from("# Synthetic sandbox report\n");
    const caption = "Synthetic notification";
    await fs.mkdir(layout.workspaceDir, { recursive: true });
    await fs.writeFile(path.join(layout.workspaceDir, name), expected, { flag: "wx" });
    await expect(fs.stat(containerPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(workspaceDir, name))).rejects.toMatchObject({ code: "ENOENT" });
    await record({ phase: "source", inHostWorkspace: false, atHostRootPath: false });

    const received: Buffer[] = [];
    const send = vi.fn(async (_to: string, text: string, options?: { mediaUrl?: string }) => {
      if (options?.mediaUrl) {
        received.push(await fs.readFile(options.mediaUrl));
      }
      return { messageId: text || "media" };
    });
    params.cfgWithAgentDefaults = {
      agents: { defaults: { workspace: workspaceDir, sandbox: cfg } },
      gateway: { controlUi: { enabled: false } },
    };
    params.workspaceDir = workspaceDir;
    params.deps = { matrix: send };
    params.job = { ...params.job, delivery: { mode: "announce", channel: "matrix", to: "!r" } };
    params.resolvedDelivery = { ok: true, mode: "explicit", channel: "matrix", to: "!r" };
    params.synthesizedText = undefined;
    const run = async (raw: string, runStartedAt: number) => {
      const { text, mediaUrls } = parseReplyDirectives(raw);
      expect(text).toBe(caption);
      if (raw !== caption) expect(mediaUrls).toEqual([containerPath]);
      return dispatchCronDelivery({
        ...params, runStartedAt, summary: text, outputText: text,
        deliveryPayloads: [{ text, mediaUrls }],
      });
    };

    const plain = await run(caption, params.runStartedAt - 1);
    expect(plain.deliveryState.status).toBe("delivered");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]).toBe(caption);
    expect(received).toHaveLength(0);
    await record({ phase: "plain", delivered: true, adapterCalls: 1 });
    send.mockClear();
    sandbox.sessionKeys = [];

    const report = await run(caption + "\nMEDIA:" + containerPath, params.runStartedAt);
    await record({
      phase: "attachment", status: report.deliveryState.status, adapterCalls: send.mock.calls.length,
      attachments: received.length, byteMatch: received[0]?.equals(expected) ?? false,
    });
    expect(report.deliveryAttempted).toBe(true);
    expect(report.deliveryError).toBeUndefined();
    expect(report.deliveryState.status).toBe("delivered");
    expect(sandbox.sessionKeys).toContain(params.runSessionKey);
    expect(send.mock.calls.map(([, text]) => text).filter(Boolean)).toEqual([caption]);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(expected);
    await record({ phase: "verified", captionAndBytes: true });
  });
}, 90_000);
TS

status=0
pnpm test "$fixture" "$structured" --maxWorkers=1 >"$proof/vitest.log" 2>&1 || status=$?
if [[ -s "$CRON_PROOF_RESULT" ]]; then
  cat "$CRON_PROOF_RESULT"
fi
if ((status != 0)); then
  tail -n 90 "$proof/vitest.log"
  exit "$status"
fi
tail -n 14 "$proof/vitest.log"
grep -Fxq '{"phase":"verified","captionAndBytes":true}' "$CRON_PROOF_RESULT"
echo 'bac888fc / #235005 problem 1 / isolated cron / real file and queue / stubbed sandbox provisioning and Matrix sender / no live Telegram'
