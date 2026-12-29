#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$RUNNER_OS" == Linux && "$GITHUB_REPOSITORY" == grootbro/openclaw-contributions ]]
[[ "$PROOF_MODE" == before || "$PROOF_MODE" == after ]]
cd "$(git rev-parse --show-toplevel)"
fixture=src/gateway/worker-environments/node-sandbox-backend.integration.test.ts
tmp=$(mktemp -d "$RUNNER_TEMP/paired-node.XXXXXXXX")
cp "$fixture" "$tmp/original.ts"
trap 'cp "$tmp/original.ts" "$fixture"; rm -rf "$tmp"' EXIT
export OPENCLAW_VITEST_RUNTIME=node OPENCLAW_VITEST_MAX_WORKERS=1
export PROOF_RESULT="$tmp/results.jsonl" PROOF_MODE

# Use the stock duplex transport, real device-folder supervisor and Gateway
# script execution pipeline. Simulate only the two machines' separate views of
# the same directory and the pairing/approval RPC transport.
python3 - "$fixture" <<'PY'
from pathlib import Path
import sys
file = Path(sys.argv[1])
source = file.read_text()
source = source[:source.index('  const createBackend = (open: OpenNodeSandboxProcess')]
source = source.replace('  const workspace = new NodeWorkerWorkspaceRuntime({', '''  const folder = tempDirs.make("node-user-project-");
  await fs.writeFile(path.join(folder,"a.txt"), "device-marker-235831");
  await fs.mkdir(path.join(folder,"sub"));
  await fs.writeFile(path.join(folder,"sub","a.txt"), "device-subfolder-235831");
  await fs.symlink(tempDirs.make("node-unrelated-"), path.join(folder,"unrelated"), "dir");
  const workspace = new NodeWorkerWorkspaceRuntime({
    folders: [folder],''')
source = source.replace('      argv: ["sh", "-c", "pwd -P"],','''      deviceFolder: folder,
      argv: ["sh", "-c", "pwd -P"],''')
assert 'deviceFolder: folder' in source and 'folders: [folder]' in source
file.write_text(source)
PY
cat >> "$fixture" <<'TS'
  expect(remoteWorkspaceDir).toBe(await fs.realpath(folder));
  return { remoteWorkspaceDir, openWith, settled: async () => await Promise.all(tasks) };
}

import { createPlacementSandbox } from "./placement-sandbox.js";
import { createDispatchEnvironmentFixtures } from "./placement-dispatch-test-fixtures.js";
import { activePlacement } from "./placement-suite.test-support.js";
import { DEVICE_FOLDER_MANIFEST_REF } from "../../worker/device-folder.js";
import { createBashSandboxConfig } from "../../agents/bash-tools.shared.js";
import { handleInvoke } from "../../node-host/invoke.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { saveExecApprovals } from "../../infra/exec-approvals-store.test-support.js";
import { readExecApprovalsSnapshot } from "../../infra/exec-approvals.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";

const rpc = vi.hoisted(() => vi.fn());
const visibility = vi.hoisted(() => ({ hidden: "", misses: 0 }));
vi.mock("../../agents/tools/gateway.js", async (original) => ({
  ...(await original()),
  callGatewayTool: rpc,
}));
vi.mock("../../infra/path-existence.js", async (original) => {
  const actual = await original();
  return {
    ...actual,
    safeStat: async (file: string) => {
      if (visibility.hidden && file === visibility.hidden) {
        visibility.misses++;
        return null;
      }
      return actual.safeStat(file);
    },
  };
});

it("235831 real paired device folder default exec and access controls", async () => {
  const state = await createOpenClawTestState({label: "device-folder-exec"});
  try {
    await state.writeConfig({});
    await captureRuntimeConfigAsyncReader()();
    saveExecApprovals({ version: 1, defaults: { security: "full", ask: "off" } });
    const node = await startPairedNodeSandbox();
    const folder = node.remoteWorkspaceDir;
    const env = {
      ...createDispatchEnvironmentFixtures().attached,
      environmentId: placement.environmentId, ownerEpoch: placement.ownerEpoch,
      providerId: "device", nodeDeviceId: nodeConnection.nodeId, sharedHost: true, sshEndpoint: null,
    };
    const open = node.openWith();
    let opens = 0;
    let reviews = 0;
    let preparedCwd = "";
    let revoke = false;
    let actions = 0;
    rpc.mockImplementation(async (method, _options, params) => {
      if (method === "node.list") {
        return {nodes: [{
          nodeId: nodeConnection.nodeId, connected: true, platform: "linux",
          caps: ["system.run.execution-context.v1"], commands: ["system.run.prepare"],
        }]};
      }
      if (method === "exec.approvals.node.get") return readExecApprovalsSnapshot();
      if (method !== "node.invoke" || params.command !== "system.run.prepare") {
        throw new Error("Unexpected RPC in paired device proof: "+method);
      }
      expect(params.nodeId).toBe(nodeConnection.nodeId);
      let response;
      await handleInvoke(
        {id:"proof-prepare", nodeId:params.nodeId, command:params.command, paramsJSON:JSON.stringify(params.params)},
        {async request(name, value) { if (name === "node.invoke.result") response = value; return {}; }},
        {current:async()=>[]},
      );
      if (!response?.ok) throw new Error(response?.error?.message ?? "Node preparation was refused");
      const payload = JSON.parse(response.payloadJSON);
      reviews++;
      preparedCwd = payload.plan.cwd;
      if (revoke) saveExecApprovals({version:1, defaults:{security:"deny",ask:"off"}});
      return {payload};
    });
    const configure = async (manifest: string) => {
      const placed = await createPlacementSandbox({
        environments: {
          get: () => env,
          openNodeSandboxProcess: async (binding, request) => {
            expect(binding).toEqual({...placement,workspaceDir:folder});
            opens++;
            if (request.argv.some((arg) => arg.includes("cat a.txt"))) actions++;
            return open(request);
          },
        },
        placement: activePlacement(placement.sessionId, {
          sessionKey: placement.sessionKey, executionMode: "remote-exec", generation: placement.ownerEpoch,
          environmentId: placement.environmentId, activeOwnerEpoch: placement.ownerEpoch,
          workspaceBaseManifestRef: manifest, remoteWorkspaceDir: folder,
        }),
        workspaceDir: folder,
        nativeTools: true,
      });
      const sandbox = createBashSandboxConfig(placed);
      expect(sandbox).toMatchObject({placement:true,placementNodeId:nodeConnection.nodeId,containerWorkdir:folder});
      return createExecTool({
        sandbox, cwd:folder, sessionKey:placement.sessionKey, agentId:"main",
        security:"full",ask:"off",allowBackground:false,notifyOnExit:false,timeoutSec:15,
      });
    };
    const exec = await configure(DEVICE_FOLDER_MANIFEST_REF);
    const command = "pwd -P && cat a.txt";
    const run = async (workdir?:string, tool=exec) => {
      const result = await tool.execute("paired-"+crypto.randomUUID(), {command,...(workdir === undefined ? {} : {workdir})});
      await node.settled();
      return result;
    };
    const text = result => result.content.map(c=>c.text ?? "").join("");
    const record = async (scenario:string, facts:object) => {
      await fs.appendFile(process.env.PROOF_RESULT!, JSON.stringify({case:scenario,...facts})+"\n");
    };
    const success = async (
      scenario:string,
      workdir?:string,
      marker = workdir ? "device-subfolder-235831" : "device-marker-235831",
    ) => {
      const prev = {opens, reviews, actions};
      const result = await run(workdir);
      const expectedCwd = workdir ? path.posix.resolve(folder,workdir) : folder;
      expect(result.details).toMatchObject({status:"completed",exitCode:0});
      expect(text(result)).toContain(expectedCwd+"\n"+marker);
      expect(preparedCwd).toBe(expectedCwd);
      expect(reviews-prev.reviews).toBe(1);
      expect(opens-prev.opens).toBeGreaterThanOrEqual(2);
      expect(actions-prev.actions).toBe(1);
      await record(scenario,{status:"completed",reviewed:true,verifiedCwd:true,markerMatch:true,commandDispatches:1});
    };
    const refusal = async (scenario:string, workdir?:string, target=exec, reachedDevice=false) => {
      const prev = {opens, reviews, actions};
      const result = await run(workdir,target);
      expect(text(result)).toContain("is unavailable or not a directory");
      expect(text(result)).not.toMatch(/device-[a-z-]+-235831/);
      expect(actions).toBe(prev.actions);
      expect(reviews).toBe(prev.reviews);
      expect(opens>prev.opens).toBe(reachedDevice);
      await record(scenario,{status:"unavailable",reachedDevice,commandDispatches:0});
    };
    await success("path present to both machines");
    visibility.hidden = folder;
    visibility.misses = 0;
    await refusal("host-backed placement still needs the host directory",undefined,await configure("sha256:"+"a".repeat(64)));
    expect(visibility.misses).toBeGreaterThan(0);
    visibility.misses = 0;
    if (process.env.PROOF_MODE === "before") {
      await refusal("default device-only path rejected by Gateway");
      expect(visibility.misses).toBeGreaterThan(0);
    } else {
      await success("default device-only path");
      await success("relative directory on device","sub");
      await success("absolute directory on device",path.join(folder,"sub"));
      // On a POSIX device a backslash is part of a filename. Make both
      // interpretations valid to catch an approved command in the wrong cwd.
      const literal = "reports\\2026";
      const nested = "reports/2026";
      const paths = [
        { name:"nested", relative:nested, marker:"device-nested-235831", absentUnder:literal },
        { name:"literal", relative:literal, marker:"device-literal-235831", absentUnder:nested },
      ];
      for (const {name, relative, marker} of paths) {
        const directory = path.posix.join(folder,relative);
        const child = path.posix.join(directory,"only-"+name);
        await fs.mkdir(child,{recursive:true});
        await fs.writeFile(path.posix.join(directory,"a.txt"),marker);
        await fs.writeFile(path.posix.join(child,"a.txt"),"device-only-"+name+"-235831");
      }
      for (const {name, relative, marker} of paths) {
        await success("relative POSIX "+name+" directory",relative,marker);
        await success("absolute POSIX "+name+" directory",path.posix.join(folder,relative),marker);
      }
      expect(visibility.misses).toBe(0);
      // The other spelling really contains the requested child. A missing
      // workdir must still be rejected before command review or dispatch.
      for (const {name, absentUnder} of paths) {
        const missing = path.posix.join(absentUnder,"only-"+name);
        await refusal("no relative fallback to "+name,missing,exec,true);
        await refusal("no absolute fallback to "+name,path.posix.join(folder,missing),exec,true);
      }
      await refusal("symlink to another directory on device","unrelated",exec,true);
      await refusal("missing on device","absent",exec,true);
      await refusal("regular file on device","a.txt",exec,true);
      await refusal("outside the bound folder",path.dirname(folder));
      await refusal("parent segments","../not-in-session");
      const prev = {reviews,actions};
      revoke = true;
      await expect(run()).rejects.toThrow("security=deny");
      expect(reviews-prev.reviews).toBe(1);
      expect(actions).toBe(prev.actions);
      await record("approval policy revoked after device preparation",{status:"denied",reviewed:true,commandDispatches:0});
    }
    await node.settled();
  } finally {
    visibility.hidden = "";
    rpc.mockReset();
    await state.cleanup();
  }
},120_000);
TS
status=0
pnpm test "$fixture" --maxWorkers=1 -t "235831 real paired device folder" >"$tmp/vitest.log" 2>&1 || status=$?
if [[ -f "$PROOF_RESULT" ]]; then cat "$PROOF_RESULT"; fi
if ((status != 0)); then
  grep -E 'FAIL |Error:|TypeError|AssertionError|Expected:|Received:|^[-+]  |^ *[0-9]+\||^ *❯ |No test files|Cannot find|failed|Timed out|not found|[Uu]nhandled' "$tmp/vitest.log" | tail -48 | cut -c1-240 || true
  exit "$status"
fi
case "$PROOF_MODE" in before) expected=3;; after) expected=19;; esac
[[ $(wc -l < "$PROOF_RESULT") -eq "$expected" ]]
echo 'Synthetic Linux paired device. Real preparation and supervisor transport in-process. Gateway directory visibility and node RPC wiring simulated.'
