#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$RUNNER_OS" == Linux && "$GITHUB_REPOSITORY" == grootbro/openclaw-contributions ]]
root=$(git rev-parse --show-toplevel)
cd "$root"
server=src/gateway/server/ws-connection/authenticated-request-dispatch.old-tab.server.test.ts
test ! -e "$server"
proof=$(mktemp -d "$RUNNER_TEMP/tts-old-tab.XXXXXXXX")
trap 'rm -f "$server"; rm -rf "$proof"' EXIT
export TTS_PROOF_DIR="$proof" OPENCLAW_VITEST_RUNTIME=node OPENCLAW_VITEST_MAX_WORKERS=1
release=4c846a0888237bb5d255af8c4f21b62acf30b82e
base=6128b85319520fbc116e1b93c947dac0c1a653ae
remote=https://github.com/openclaw/openclaw.git

# Each client, protocol library and handshake harness comes from its pinned tree.
# Only external dependencies and test tooling are reused from the candidate install.
extract_client() {
  local label=$1 sha=$2 ref=$3 dest="$proof/$1"
  if ! git cat-file -e "$sha^{commit}" 2>/dev/null; then
    git fetch --quiet --no-tags --depth=1 "$remote" "$ref"
    test "$(git rev-parse 'FETCH_HEAD^{commit}')" = "$sha"
  fi
  echo "$label $sha"
  mkdir "$dest"
  git archive "$sha" ui packages src scripts config tsconfig.json package.json pnpm-workspace.yaml |
    tar -x -C "$dest"
  for dep in node_modules ui/node_modules packages/*/node_modules; do
    if [[ -d "$dep" && -d "$dest/$(dirname "$dep")" ]]; then
      ln -s "$root/$dep" "$dest/$dep"
    fi
  done
  cp "$proof/old-tab.node.test.ts" "$dest/ui/src/api/"
  cp "$proof/vitest.old-tab.config.ts" "$dest/ui/"
}

cat >"$proof/vitest.old-tab.config.ts" <<'TS'
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { controlUiLocaleModulesPlugin } from "./config/control-ui-locales.ts";
import { controlUiSolidPlugin } from "./config/control-ui-solid.ts";

const sourceRoot = resolve("..");
const { paths } = JSON.parse(readFileSync("../tsconfig.json", "utf8")).compilerOptions;
const alias = Object.keys(paths)
  .filter((name) => name.startsWith("@openclaw/"))
  .sort((a, b) => b.length - a.length)
  .map((name) => ({
    find: new RegExp("^" + name.replace("*", "(.+)") + "$"),
    replacement: resolve(sourceRoot, paths[name][0].replace("*", "$1")),
  }));

export default defineConfig({
  resolve: { alias },
  plugins: [controlUiLocaleModulesPlugin(), controlUiSolidPlugin()],
  test: { environment: "node", include: ["src/api/old-tab.node.test.ts"], testTimeout: 10_000 },
});
TS

cat >"$proof/old-tab.node.test.ts" <<'TS'
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { gatewaySuccessFrame } from "../test-helpers/gateway-frames.test-support.ts";
import { startConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";

let nextId = 0;
const createClient = useHandshakeHarness({ randomUUID: () => "tab-" + ++nextId });
const file = process.env.TTS_PROOF_DIR + "/" + process.env.TTS_TAB_LABEL;

it("sends the old tab's real connect caps and resolves a short tts.speak", async () => {
  vi.stubGlobal("document", {
    documentElement: { getAttribute: () => null },
    visibilityState: "visible",
  });
  const client = createClient({ clientName: "openclaw-control-ui", foregroundReconnect: true });
  const { ws, connectFrame } = await startConnect(client);
  expect(connectFrame.method).toBe("connect");
  const { caps, client: { id, mode } } = connectFrame.params;
  expect(id).toBe("openclaw-control-ui");
  expect(caps).toContain("long-operation-receipts-v1");
  expect(caps).not.toContain("tts-speak-receipt");
  ws.emitMessage(gatewaySuccessFrame(connectFrame.id, {
    type: "hello-ok", protocol: 4,
    auth: { role: "operator", scopes: ["operator.write"] },
    features: { methods: ["health", "tts.speak"], capabilities: ["long-operation-receipts-v1"] },
    policy: { tickIntervalMs: 30_000 },
  }));
  await vi.advanceTimersByTimeAsync(0);
  const result = client.request("tts.speak", { text: "Short read." });
  await vi.advanceTimersByTimeAsync(0);
  const request = ws.sent.map((s) => JSON.parse(s)).filter((m) => m.method === "tts.speak");
  expect(request).toHaveLength(1);
  const frame = request[0];
  expect(frame).toMatchObject({ type: "req", params: { text: "Short read." } });
  const capture = { caps, clientInfo: { id, mode }, frame };
  if (process.env.TTS_TAB_PHASE === "capture") {
    // Negative control: a synthetic intermediate response would resolve this old call too early.
    ws.emitMessage(gatewaySuccessFrame(frame.id, { status: "accepted" }));
    expect(await result).toEqual({ status: "accepted" });
    writeFileSync(file + ".request.json", JSON.stringify(capture));
  } else {
    expect(capture).toEqual(JSON.parse(readFileSync(file + ".request.json", "utf8")));
    const frames = JSON.parse(readFileSync(file + ".responses.json", "utf8"));
    expect(frames).toHaveLength(1);
    expect(frames[0].id).toBe(frame.id);
    for (const response of frames) ws.emitMessage(response);
    const audio = await result;
    expect(audio).toEqual(frames[0].payload);
    expect(audio).toMatchObject({ audioBase64: "AQID", provider: "fixture", mimeType: "audio/mpeg" });
    expect(ws.lastClose).toBeNull();
    writeFileSync(file + ".proof.json", JSON.stringify({
      tab: process.env.TTS_TAB_LABEL, client: capture.clientInfo, caps,
      syntheticAcceptedResolvedEarly: true, dispatcherFrames: frames.length,
      finalAudioBytes: Buffer.from(audio.audioBase64, "base64").length, closed: false,
    }) + "\n");
  }
});
TS

cat >"$server" <<'TS'
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { installGatewayTestHooks } from "../../test-helpers.js";
import { createRequestGate } from "./authenticated-request-dispatch.fixtures.test-support.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
} from "./authenticated-request-dispatch.test-support.js";

installGatewayTestHooks({ scope: "suite" });

it.each(["v2026.12.22", "pre-pr"])("returns a final frame only for %s", async (label) => {
  const file = process.env.TTS_PROOF_DIR + "/" + label;
  const { caps, clientInfo, frame } = JSON.parse(readFileSync(file + ".request.json", "utf8"));
  const client = createOperatorWsClient({ socket: new EventEmitter(), clientInfo });
  client.connect.caps = caps;
  const gate = createRequestGate();
  const audio = {
    audioBase64: "AQID", provider: "fixture", mimeType: "audio/mpeg",
    outputFormat: "mp3", fileExtension: ".mp3",
  };
  const { dispatcher, send, close } = createDispatchTestHarness({
    extraHandlers: {
      "tts.speak": async ({ respond }) => {
        await gate.wait();
        respond(true, audio);
      },
    },
  });
  const running = dispatcher.dispatch(frame, client);
  await gate.during(running, () => expect(send).not.toHaveBeenCalled());
  expect(close).not.toHaveBeenCalled();
  const frames = send.mock.calls.map(([response]) => response);
  expect(frames).toHaveLength(1);
  expect(frames[0]).toMatchObject({ type: "res", id: frame.id, ok: true, payload: audio });
  writeFileSync(file + ".responses.json", JSON.stringify(frames));
});
TS

run_ui() {
  (
    cd "$proof/$1/ui"
    export TTS_TAB_LABEL="$1" TTS_TAB_PHASE="$2"
    "$root/node_modules/.bin/vitest" run --config vitest.old-tab.config.ts \
      --maxWorkers=1 src/api/old-tab.node.test.ts
  )
}

extract_client v2026.12.22 "$release" refs/tags/v2026.12.22
extract_client pre-pr "$base" "$base"
for label in v2026.12.22 pre-pr; do
  run_ui "$label" capture
  test -s "$proof/$label.request.json"
done
pnpm test "$server" --maxWorkers=1
for label in v2026.12.22 pre-pr; do
  run_ui "$label" replay
  test -s "$proof/$label.proof.json"
  cat "$proof/$label.proof.json"
done
