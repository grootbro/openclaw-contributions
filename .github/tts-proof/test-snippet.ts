// Inside the original suite.withPage callback. Only synthetic measurements go into the proof.
const logProbe = async (phase: string, facts: Record<string, unknown> = {}) =>
  writeFile(process.env.TTS_PROOF_FILE!, JSON.stringify({ phase, ...facts }) + "\n", { flag: "a" });
await logProbe("fixture-ready");
type Receipt = { kind: "accepted" | "audio" | "error"; atMs: number; matches?: boolean };
type Connection = { closed: boolean; offered: boolean; negotiated: boolean };
const calls: Array<{
  socket: Connection;
  sent: number;
  textMatches: boolean;
  answers: Receipt[];
}> = [];
const cap = "tts-speak-receipt";
const catalogs = new Map<string, boolean>();
const seenHellos: Record<string, unknown>[] = [];
page.on("websocket", (ws) => {
  const socket: Connection = { closed: false, offered: false, negotiated: false };
  let offeredRevision: string | undefined;
  const frames = new ControlUiWebSocketFrames();
  const pending = new Map<string, number>();
  ws.on("close", () => {
    socket.closed = true;
    frames.dispose();
  });
  ws.on("framesent", ({ payload }) => {
    frames.sent(payload);
    const frame = JSON.parse(payload.toString());
    if (frame.method === "connect") {
      offeredRevision = frame.params?.caps?.find((c: string) => c.startsWith("hello-feature-catalog-v1:"))?.split(":")[1];
      socket.offered = frame.params?.caps?.includes(cap) === true;
    }
    if (frame.method === "tts.speak" && typeof frame.id === "string") {
      const index = calls.length;
      pending.set(frame.id, index);
      calls.push({ socket, sent: performance.now(), textMatches: frame.params?.text === replies[index], answers: [] });
    }
  });
  ws.on("framereceived", ({ payload }) => {
    const packet = frames.received(payload);
    if (!packet?.complete) return;
    const frame = JSON.parse(packet.text);
    if (frame.payload?.type === "hello-ok") {
      const features = frame.payload.features;
      const revision = features?.catalogRevision;
      const unchanged = features?.catalogUnchanged === true;
      const echoed = features?.capabilities?.includes(cap) === true;
      if (revision && !unchanged) catalogs.set(revision, echoed);
      socket.negotiated = unchanged ? Boolean(revision && revision === offeredRevision && catalogs.get(revision)) : echoed;
      seenHellos.push({ offered: socket.offered, revision: Boolean(revision), unchanged, echoed, negotiated: socket.negotiated });
    }
    const index = pending.get(frame.id);
    if (index === undefined || frame.type !== "res") return;
    const call = calls[index]!;
    const atMs = Math.round(performance.now() - call.sent);
    const body = frame.payload;
    if (frame.ok && body?.status === "accepted") {
      call.answers.push({ kind: "accepted", atMs });
    } else if (frame.ok && typeof body?.audioBase64 === "string") {
      call.answers.push({
        kind: "audio",
        atMs,
        matches: body.provider === "tts-local-cli" && body.mimeType === "audio/wav" &&
          Buffer.from(body.audioBase64, "base64").equals(speechWav(index)),
      });
    } else {
      call.answers.push({ kind: "error", atMs });
    }
  });
});

await page.route(/^https?:\/\//, (route) =>
  ["127.0.0.1", "localhost", "[::1]"].includes(new URL(route.request().url()).hostname)
    ? route.continue()
    : route.abort(),
);
await page.addInitScript(() => {
  localStorage.setItem("openclaw:control-ui:community-invite:v3", JSON.stringify({ dismissedAtMs: Date.now() }));
  // The UI creates detached native Audio elements. Observe real browser events, excluding its data: primer.
  const durations: number[] = [];
  Object.assign(window, { __ttsEndedMs: durations });
  window.Audio = new Proxy(window.Audio, {
    construct(target, args) {
      const audio = Reflect.construct(target, args) as HTMLAudioElement;
      let playingMs = 0;
      audio.addEventListener("playing", () => {
        playingMs = audio.currentSrc.startsWith("blob:") ? Math.round(audio.duration * 1000) : 0;
      });
      audio.addEventListener("ended", () => {
        if (playingMs > 0) durations.push(playingMs);
        playingMs = 0;
      });
      return audio;
    },
  });
});
const played = () => page.evaluate(() =>
  (window as Window & { __ttsEndedMs?: number[] }).__ttsEndedMs ?? [],
);
await page.goto(url.href);
await enterControlUiSession(page);
await waitForControlUiGatewayReady(page);
await logProbe("control-ui-connected");
for (const [index, holdMs] of [0, 65_000].entries()) {
  const sample = index === 0 ? "short" : "delayed";
  const composer = page.getByRole("textbox", { name: "Chat composer", exact: true });
  await composer.fill("Please give spoken answer " + (index + 1) + ".");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const group = page.locator(".chat-group.assistant").filter({ hasText: replies[index]!.slice(0, 31) });
  await group.waitFor({ state: "visible", timeout: 45_000 });
  await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "detached", timeout: 30_000 });
  await group.hover();
  const button = group.getByRole("button", { name: "Read aloud", exact: true });
  await logProbe("assistant-visible", { sample });
  await button.click({ timeout: 20_000 });
  await expect.poll(() => calls.length).toBe(index + 1);
  const call = calls[index]!;
  await logProbe("tts.speak", {
    sample, characters: replies[index]!.length, textMatches: call.textMatches,
    offered: call.socket.offered, negotiated: call.socket.negotiated, seenHellos,
  });
  await expect.poll(() => call.answers.length, { timeout: 10_000 }).toBe(1);
  expect(call.socket.offered).toBe(true);
  expect(call.socket === calls[0]?.socket && !call.socket.closed).toBe(true);
  expect(call.textMatches).toBe(true);
  const first = call.answers[0]!;
  expect(first.kind).toBe("accepted");
  expect(first.atMs).toBeLessThan(10_000);
  await logProbe("accepted", { sample, receiptMs: first.atMs, negotiated: call.socket.negotiated });
  await expect.poll(() => provider.speech.length, { timeout: 30_000 }).toBe(index + 1);
  if (holdMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, holdMs));
  await logProbe("before-release", { sample, open: !call.socket.closed, answers: call.answers });
  expect(call.socket.closed).toBe(false);
  expect(call.answers).toHaveLength(1);
  expect(calls).toHaveLength(index + 1);
  expect(await played()).toHaveLength(index);
  await logProbe("synthesis-pending", { sample, holdMs, socketOpen: true });
  provider.release(index);
  await expect.poll(() => call.answers.length, { timeout: 20_000 }).toBe(2);
  const final = call.answers[1]!;
  await logProbe("final", { sample, result: final.kind, wavBytesEqual: final.matches, finalMs: final.atMs });
  expect(final.kind).toBe("audio");
  expect(final.matches).toBe(true);
  if (holdMs > 0) expect(final.atMs).toBeGreaterThan(60_000);
  else expect(final.atMs).toBeLessThan(60_000);
  await expect.poll(played, {timeout: 10000}).toEqual(index === 0 ? [100] : [100, 1000]);
  await expect.poll(() => button.count()).toBe(1);
  expect(call.socket.closed).toBe(false);
  expect(calls).toHaveLength(index + 1);
  await logProbe("played", {
    sample, acceptedMs: first.atMs, finalMs: final.atMs, sameRequest: true, sameSocket: true,
    wavBytesEqual: true, chromiumEndedMs: (await played())[index], disconnects: 0,
  });
}
expect(provider.speech).toHaveLength(2);
expect(provider.turns()).toBe(2);
expect(calls.every(call => call.socket.negotiated)).toBe(true);
