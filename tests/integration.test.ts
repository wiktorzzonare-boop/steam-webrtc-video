import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const webrtcRoomSrc = readFileSync(join(root, "src", "webrtcRoom.ts"), "utf8");

describe("web guest assets", () => {
  const webviewHtml = readFileSync(join(root, "webview", "index.html"), "utf8");
  const docsHtml = readFileSync(join(root, "docs", "index.html"), "utf8");

  test("docs/index.html is published in sync with webview/index.html", () => {
    expect(docsHtml).toBe(webviewHtml);
  });

  test("web guest exposes microphone, camera and speaker selectors", () => {
    expect(webviewHtml).toContain('id="micSelect"');
    expect(webviewHtml).toContain('id="camSelect"');
    expect(webviewHtml).toContain('id="speakerSelect"');
    expect(webviewHtml).toContain("Mikrofon");
    expect(webviewHtml).toContain("Kamera");
    expect(webviewHtml).toContain("Högtalare");
  });

  test("web guest uses viewport filling layout and responsive grid", () => {
    expect(webviewHtml).toContain("100dvh");
    expect(webviewHtml).toContain("ResizeObserver");
    expect(webviewHtml).toContain("computeGridLayout");
    expect(webviewHtml).toContain("devicechange");
  });

  test("web guest cleans up safely after leaving a call", () => {
    expect(webviewHtml).toContain("function removeParticipant(peerId, ownerState)");
    expect(webviewHtml).toContain("removeParticipant(peerId, s)");
    expect(webviewHtml).toContain("if (!state) return null;");
    expect(webviewHtml).toMatch(/safePeerId[\s\S]{0,120}[a-zA-Z0-9:_-]/);
  });

  test("web guest limits automatic camera switching to one attempt", () => {
    expect(webviewHtml).toContain("camAutoSwitchCount");
    expect(webviewHtml).toContain("if (camAutoSwitchCount >= 1) return;");
    expect(webviewHtml).toContain("e.isTrusted");
  });

  test("web guest sets a no-referrer policy and clamps display names to 32 chars", () => {
    expect(webviewHtml).toContain('<meta name="referrer" content="no-referrer"');
    expect(docsHtml).toContain('<meta name="referrer" content="no-referrer"');
    expect(webviewHtml).toContain("slice(0,32)");
    expect(webrtcRoomSrc).toContain("slice(0, 32)");
  });

  test("web guest parses hash, ?r= and ?room= room IDs from the URL", () => {
    expect(webviewHtml).toContain("function roomFromLocation()");
    expect(webviewHtml).toContain("#\\/?([a-zA-Z0-9_-]{8,64})");
    expect(webviewHtml).toContain("[?&](?:r|room)=");
    expect(webviewHtml).toContain('history.replaceState(null, "", "#" + roomId)');
  });

  test("web guest only uses innerHTML to clear containers (no HTML injection)", () => {
    const assignments = webviewHtml.match(/\.innerHTML\s*=\s*[^;\n]+/g) || [];
    expect(assignments.length).toBeGreaterThan(0);
    for (const assignment of assignments) {
      expect(assignment.trim()).toMatch(/\.innerHTML\s*=\s*""\s*$/);
    }
  });
});

describe("room module hardening", () => {
  test("joinRoom tears down local peer when signaling never opens", () => {
    expect(webrtcRoomSrc).toMatch(/try\s*\{\s*await waitForOpen\(localPeer, 10000\);\s*\}\s*catch/);
    expect(webrtcRoomSrc).toContain("hangupCall(state);");
  });

  test("post-hangup callbacks are ignored", () => {
    expect(webrtcRoomSrc).toContain("if (state.intentionalHangup) return;");
  });
});

describe("voice isolation, in-room chat and screen-share fallback", () => {
  const webviewHtml = readFileSync(join(root, "webview", "index.html"), "utf8");

  test("room module and web guest expose a persisted voice-isolation toggle", () => {
    expect(webrtcRoomSrc).toContain("createVoiceIsolationProcessor");
    expect(webrtcRoomSrc).toContain("setVoiceIsolationEnabled");
    expect(webrtcRoomSrc).toContain("replaceTrack(newTrack)");
    expect(webrtcRoomSrc).toContain("buildVoiceIsolationAudioConstraints");
    expect(webrtcRoomSrc).toContain("readVoiceIsolationPreference");
    expect(webviewHtml).toContain("Röstisolering");
    expect(webviewHtml).toContain("steamwebrtc.voiceIsolation");
    expect(webviewHtml).toContain("createVoiceIsolation");
    expect(webviewHtml).toContain("replaceAudioForAll");
  });

  test("voice isolation graph uses the documented filter and gate settings", () => {
    const audioFilter = readFileSync(join(root, "src", "audioFilter.ts"), "utf8");
    expect(audioFilter).toContain("highpassHz: 90");
    expect(audioFilter).toContain("lowpassHz: 7800");
    expect(audioFilter).toContain("presenceHz: 2500");
    expect(audioFilter).toContain("presenceGainDb: 2.5");
    expect(audioFilter).toContain("gateFloorDb: -36");
    expect(audioFilter).toContain("attackMs: 8");
    expect(audioFilter).toContain("holdMs: 220");
    expect(audioFilter).toContain("releaseMs: 120");
    expect(audioFilter).toContain("createDynamicsCompressor");
    expect(audioFilter).toContain("createMediaStreamDestination");
  });

  test("in-room chat is validated and rendered without HTML injection", () => {
    expect(webrtcRoomSrc).toContain("parseChatMessage");
    expect(webrtcRoomSrc).toContain("sendChatMessage");
    expect(webrtcRoomSrc).toContain("chat-message");
    expect(webviewHtml).toContain("parseChatPacket");
    expect(webviewHtml).toContain("Rumschatt");
    expect(webviewHtml).toContain("chatUnread");
    expect(webviewHtml).toContain("body.textContent = msg.text");
    // Chat must never build message HTML from packet text.
    expect(webviewHtml).not.toMatch(/innerHTML\s*=\s*[^"']*msg\.text/);
  });

  test("screen sharing falls back to legacy desktop capture only on transient errors", () => {
    expect(webrtcRoomSrc).toContain("grabDesktopCapture");
    expect(webrtcRoomSrc).toContain('chromeMediaSource: "desktop"');
    expect(webrtcRoomSrc).toContain("isDesktopCaptureFallbackError(first.name)");
    expect(webrtcRoomSrc).toContain("NotAllowedError");
    expect(webrtcRoomSrc).toMatch(/if \(!isDesktopCaptureFallbackError\(first\.name\)\)/);
    expect(webviewHtml).toContain("chromeMediaSource");
    expect(webviewHtml).toContain("isRetryable");
  });
});
