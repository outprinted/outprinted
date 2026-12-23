import { expect } from "@playwright/test";
import { block, py } from "../src/cad/build123d/programs.testing";
import { models, open, seed, test } from "./page";

test.use({
  permissions: ["microphone"],
  launchOptions: {
    args: [
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ],
  },
});

const PLATE = py(`show(${block("length", 40, 10)})`, "# A plate\nlength = 80  # [20:1:200]");

const CLAUDE = {
  id: "acp/claude",
  name: "Claude Code",
  about: "Claude Code on this machine.",
  models: [{ id: "acp/claude/opus", name: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", levels: [] }],
};

const CODEX = {
  id: "acp/codex",
  name: "Codex",
  about: "Codex on this machine.",
  realtimeVoice: true,
  models: [{ id: "acp/codex/gpt-6.1-sol", name: "gpt-6.1-sol", label: "GPT-6.1 Sol", levels: ["medium", "high"] }],
};

test("uses a WebRTC microphone and speaker for Codex and archives a voice-only conversation", async ({ page }) => {
  await models(page, { agents: [CLAUDE, CODEX] });
  const id = await seed(page, PLATE, "voice");
  await open(page, id);

  await expect(page.getByRole("button", { name: "Start voice mode" })).toHaveCount(0);
  await page.getByRole("button", { name: "Model" }).click();
  await page.getByRole("tab", { name: "Codex" }).click();
  await page.getByRole("option", { name: /GPT-6\.1 Sol/ }).click();
  await page.keyboard.press("Escape");
  const start = page.getByRole("button", { name: "Start voice mode" });
  await expect(start).toBeVisible();

  // Keep the app-server RPC and transcripts real through the fixture. A second Chromium peer
  // answers the offer to exercise ICE, microphone RTP, and audio playback with no service credentials.
  await page.route(`**/api/session/${id}/voice/start`, async (route) => {
    const offered = route.request().postDataJSON() as { sdp: string };
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const sdp = await page.evaluate(async (offer) => {
      const peer = new RTCPeerConnection();
      const audio = new AudioContext();
      (window as Window & { voiceTestPeer?: RTCPeerConnection }).voiceTestPeer = peer;
      await audio.resume();
      const speaker = audio.createMediaStreamDestination();
      const tone = audio.createOscillator();
      const volume = audio.createGain();
      volume.gain.value = 0.1;
      tone.connect(volume).connect(speaker);
      tone.start();
      await peer.setRemoteDescription({ type: "offer", sdp: offer });
      peer.addTrack(speaker.stream.getAudioTracks()[0]!, speaker.stream);
      await peer.setLocalDescription(await peer.createAnswer());
      if (peer.iceGatheringState !== "complete") {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, 2500);
          peer.onicegatheringstatechange = () => {
            if (peer.iceGatheringState !== "complete") return;
            clearTimeout(timer);
            resolve();
          };
        });
      }
      return peer.localDescription!.sdp;
    }, offered.sdp);
    await route.fulfill({ response, json: { ...await response.json(), sdp } });
  });

  await start.click();
  const voice = page.getByRole("region", { name: "Voice mode" });
  const transcript = voice.getByRole("region", { name: "Live voice transcript" });
  await expect(transcript).toContainText("Make a mounting bracket");
  await expect(transcript).toContainText("Got it, building a bracket now.");
  await expect(voice.getByText("Codex is working on the part…")).toBeVisible();
  await expect(voice.getByRole("button", { name: "End voice mode" })).toHaveText("End & stop");
  await expect.poll(() => page.evaluate(async () => {
    const peer = (window as Window & { voiceTestPeer?: RTCPeerConnection }).voiceTestPeer;
    const stats = await peer?.getStats();
    return [...(stats?.values() ?? [])].some((item) => item.type === "inbound-rtp" && item.kind === "audio" && item.packetsReceived > 0);
  })).toBe(true);
  await expect.poll(() => voice.locator("audio").evaluate((node: HTMLAudioElement) => !!node.srcObject && !node.paused)).toBe(true);

  await voice.getByRole("button", { name: "Mute microphone" }).click();
  await expect(voice.getByRole("button", { name: "Unmute microphone" })).toHaveAttribute("aria-pressed", "true");
  await voice.getByRole("button", { name: "Unmute microphone" }).click();

  await page.getByRole("button", { name: "Conversation", exact: true }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop voice mode" })).toBeVisible();

  const stopped = page.waitForResponse((r) => r.url().endsWith(`/api/session/${id}/voice/stop`) && r.request().method() === "POST");
  await page.keyboard.press("Escape");
  expect((await stopped).ok()).toBe(true);
  await expect(start).toBeVisible();

  await page.getByRole("button", { name: "Conversation", exact: true }).click();
  await page.getByRole("menuitem", { name: "New conversation" }).click();
  await page.getByRole("button", { name: "Model" }).click();
  await page.getByRole("tab", { name: "Claude Code" }).click();
  await page.getByRole("option", { name: /Claude Opus 5\.5/ }).click();
  await page.keyboard.press("Escape");
  await expect(start).toHaveCount(0);
});
