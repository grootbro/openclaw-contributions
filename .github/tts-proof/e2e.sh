#!/usr/bin/env bash
# Disposable runner only. Build the unmodified product and reuse the upstream loopback fixture.
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$RUNNER_OS" == Linux && "$GITHUB_REPOSITORY" == grootbro/openclaw-contributions ]]
fixture=ui/src/e2e/chat-tts-supplement.real-gateway.e2e.test.ts
proof=$(mktemp -d "$RUNNER_TEMP/tts-proof.XXXXXXXX")
export TTS_PROOF_FILE="$proof/results.jsonl"
export RAYON_NUM_THREADS=2 GOMAXPROCS=2 GOMEMLIMIT=3500MiB
export OPENCLAW_TSDOWN_MAX_OLD_SPACE_MB=4608 NODE_OPTIONS=--max-old-space-size=4608
export OPENCLAW_VITEST_RUNTIME=node OPENCLAW_VITEST_MAX_WORKERS=1 OPENCLAW_E2E_WORKERS=1
pnpm build:runtime
pnpm exec playwright install chromium

cp "$fixture" "$proof/upstream.ts"
trap 'cp "$proof/upstream.ts" "$fixture"' EXIT
python3 - "$fixture" <<'PY'
from pathlib import Path
import sys
from textwrap import indent

fixture = Path(sys.argv[1])
source = fixture.read_text()
snippet = Path(".github/tts-proof/test-snippet.ts").read_text()
# Keep the stock provider, Gateway process, Chromium, auth, session creation and cleanup.
first = source.index("              let historyConnection = 0;")
last = source.index("              expect(provider.turns()).toBe(3);", first)
end = source.index("\n", last)
source = source[:first] + indent(snippet.rstrip(), "              ") + source[end:]
for old, new in [
    ("attaches delayed speech to each original answer live and after reload",
     "plays short and delayed Read aloud results on a single live Gateway socket"),
    ("startServerBeforeBrowser: true,", "startServerBeforeBrowser: true, setupTimeoutMs: 120_000,"),
    ('name: "speech-supplement",', 'name: "speech-supplement", startTimeoutMs: 90_000,'),
    ("timeoutMs: 60_000,", "timeoutMs: 120_000,"),
    ("}, 180_000);", "}, 240_000);"),
    ('"The second spoken answer stays visible.",',
     '"The second spoken answer stays visible. " + Array.from({ length: 48 }, (_, n) => "Local sentence " + (n + 1) + ".").join(" "),'),
    ("function speechWav() {", "function speechWav(index: number) {"),
    ("const samples = 1_600;", "const samples = index === 0 ? 1_600 : 16_000;"),
    (".end(speechWav());", ".end(speechWav(index));"),
]:
    if source.count(old) != 1:
        raise SystemExit("Unexpected upstream TTS fixture layout")
    source = source.replace(old, new)
fixture.write_text(source)
PY

# Suppress the raw fixture output, which may include private dashboard URLs on failure.
export OPENCLAW_E2E_USE_PREBUILT_DIST=1 NODE_OPTIONS=--max-old-space-size=3072
unset OPENCLAW_UI_E2E_ALLOW_MISSING_CHROMIUM OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY
status=0
pnpm test:ui:e2e "$fixture" --maxWorkers=1 >"$proof/vitest.log" 2>&1 || status=$?
if [[ -s "$TTS_PROOF_FILE" ]]; then
  cat "$TTS_PROOF_FILE"
fi
if ((status != 0)); then
  # Only emit known diagnostic labels. Do not copy logs or browser artifacts off the runner.
  grep -Eio 'test timed out|hook timed out|no test files found|cannot find module|cannot find package|syntaxerror|typeerror|referenceerror|assertionerror|timeouterror|executable doesn.t exist|out of memory|gateway first reply timeout|gateway startup timed out|unexpected token|transform failed|tts synthesis failed' "$proof/vitest.log" | sort -u || true
  exit "$status"
fi
test "$(grep -c '"phase":"played"' "$TTS_PROOF_FILE")" -eq 2
