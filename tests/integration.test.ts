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

  test("web guest exposes all five device and quality selectors", () => {
    expect(webviewHtml).toContain('id="micSelect"');
    expect(webviewHtml).toContain('id="camSelect"');
    expect(webviewHtml).toContain('id="speakerSelect"');
    expect(webviewHtml).toContain('id="camQualitySel"');
    expect(webviewHtml).toContain('id="screenQualitySel"');
    expect(webviewHtml).toContain("Mikrofon");
    expect(webviewHtml).toContain("Kamera");
    expect(webviewHtml).toContain("Högtalare");
    expect(webviewHtml).toContain("Kamerakvalitet");
    expect(webviewHtml).toContain("Skärmkvalitet");
  });

  test("web guest ships a restrictive Content-Security-Policy meta header", () => {
    expect(webviewHtml).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(docsHtml).toContain('<meta http-equiv="Content-Security-Policy"');
    // Script execution is limited to same-origin plus the PeerJS CDN; no object/base hijacking.
    expect(webviewHtml).toMatch(/script-src 'self' 'unsafe-inline' https:\/\/unpkg\.com/);
    expect(webviewHtml).toContain("object-src 'none'");
    expect(webviewHtml).toContain("base-uri 'self'");
  });

  test("web guest offers a copy-invite-link button with Swedish confirmation", () => {
    expect(webviewHtml).toContain('id="copyInviteBtn"');
    expect(webviewHtml).toContain("Kopiera bjudningslänk");
    expect(webviewHtml).toContain('id="copyConfirm"');
    expect(webviewHtml).toContain("Kopierat!");
    expect(webviewHtml).toContain("function copyInviteLink()");
  });

  test("web guest has a gear settings popover for device selection", () => {
    expect(webviewHtml).toContain('id="settingsBtn"');
    expect(webviewHtml).toContain('title="Inställningar"');
    expect(webviewHtml).toContain('id="settingsPop"');
    // Popover opens on click and closes on outside pointerdown.
    expect(webviewHtml).toMatch(/settingsBtn\.onclick[\s\S]{0,80}settingsPop\.classList\.toggle\("open"\)/);
    expect(webviewHtml).toMatch(/pointerdown[\s\S]{0,200}settingsPop\.classList\.remove\("open"\)/);
  });

  test("web guest shows a 'Kamera av' placeholder and muted-microphone badge", () => {
    expect(webviewHtml).toContain('"Kamera av"');
    expect(webviewHtml).toContain('mutedBadge.textContent = "Tystad"');
    // Badge visibility is driven by the media-state packet, not local guesses.
    expect(webviewHtml).toMatch(/rec\.mutedBadge\.style\.display = p\.micMuted \? "block" : "none"/);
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
    expect(webviewHtml).toContain("#\\/?([a-zA-Z0-9_-]{6,64})");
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

describe("call connectivity, icon toolbar, avatars and connection quality", () => {
  const webviewHtml = readFileSync(join(root, "webview", "index.html"), "utf8");
  const webrtcRoomSrc = readFileSync(join(root, "src", "webrtcRoom.ts"), "utf8");
  const typesSrc = readFileSync(join(root, "src", "types.ts"), "utf8");

  test("mesh initiation is deterministic on both sides and announce uses the real peer id", () => {
    expect(webviewHtml).toContain("function shouldInitiatePeerConnection(localPeerId, remotePeerId)");
    expect(webviewHtml).toContain("if (shouldInitiatePeerConnection(localId, remotePeerId))");
    expect(webviewHtml).not.toContain("if (localId < remotePeerId)");
    expect(webviewHtml).not.toContain("if (localId > fromPeerId)");
    expect(webviewHtml).toMatch(/type === "announce"[\s\S]{0,700}maybeConnectToPeer\(peerId\)/);
    expect(webrtcRoomSrc).toContain("shouldInitiatePeerConnection(localId, remotePeerId)");
    expect(webrtcRoomSrc).toMatch(/type === "announce"[\s\S]{0,900}maybeConnectToPeer\(state, opts, peerId\)/);
  });

  test("guest learns the coordinator's real local peer id for media and data routing", () => {
    expect(webviewHtml).toContain("function resolveCoordinatorSender(coordinatorId, data)");
    expect(webviewHtml).toContain("state.coordinatorLocalId = announced");
    expect(webviewHtml).toContain("coordinatorLocalId: null");
    expect(webrtcRoomSrc).toContain("function resolveCoordinatorSender(state: CallState, coordinatorId: string, data: unknown)");
    expect(webrtcRoomSrc).toContain("state.coordinatorLocalId = announced");
    expect(typesSrc).toContain("coordinatorLocalId: string | null;");
  });

  test("coordinator links are kept separate from direct mesh data channels", () => {
    expect(webviewHtml).toContain("function participantDataConn(peerId)");
    expect(webviewHtml).toContain("p.coordConn");
    expect(webviewHtml).toContain("function setupDataConn(conn, fromCoordinatorPeer)");
    expect(webviewHtml).toContain("setupDataConn(conn, true)");
    expect(webrtcRoomSrc).toContain("function participantDataConn(state: CallState, peerId: string)");
    expect(typesSrc).toContain("coordConn: DataConnection | null;");
    expect(webrtcRoomSrc).toContain("function setupDataConn(state: CallState, opts: JoinRoomOptions, conn: DataConnection, fromCoordinatorPeer = false)");
    expect(webrtcRoomSrc).toContain("setupDataConn(state, opts, conn, true)");
    // One preferred route per recipient, preferring a direct channel.
    expect(webviewHtml).toMatch(/function participantDataConn[\s\S]{0,500}if \(p && p\.dataConn && p\.dataConn\.open\) return p\.dataConn;[\s\S]{0,220}p\.coordConn/);
    expect(webrtcRoomSrc).toMatch(/function participantDataConn[\s\S]{0,400}if \(p\?\.dataConn\?\.open\) return p\.dataConn;[\s\S]{0,200}p\?\.coordConn/);
  });

  test("toolbar buttons are icon-only with title/aria state and Swedish labels", () => {
    expect(webviewHtml).toContain("button.tool .lbl{position:absolute;width:1px");
    expect(webviewHtml).toContain("function setToolOff(btn, off)");
    expect(webviewHtml).toContain("function setToolActive(btn, active)");
    expect(webviewHtml).toContain('btn.setAttribute("aria-pressed", off ? "false" : "true")');
    expect(webviewHtml).toContain("function setMicButtonState(on)");
    expect(webviewHtml).toContain("function setCamButtonState(on)");
    expect(webviewHtml).toContain("function setScreenButtonState(sharing)");
    expect(webviewHtml).toContain('id="micBtn" class="tool"');
    expect(webviewHtml).toContain('id="camBtn" class="tool"');
    expect(webviewHtml).toContain('id="screenBtn" class="tool"');
    expect(webviewHtml).toContain('id="voiceBtn" class="tool"');
    expect(webviewHtml).toContain('id="fsBtn" class="tool"');
    expect(webviewHtml).toContain('id="chatBtn" class="tool"');
    expect(webviewHtml).toContain('data-off="1"');
    expect(webviewHtml).toContain('data-active="1"');
    expect(webviewHtml).toContain('<span class="lbl">Mikrofon: PÅ</span>');
    expect(webviewHtml).toContain('title="Dela hela skärmen eller ett fönster"');
    expect(webviewHtml).not.toContain("style.backgroundColor");
  });

  test("camera-off placeholder is a colored initials avatar for local and remote peers", () => {
    expect(webviewHtml).toContain(".avatarOff .avCircle");
    expect(webviewHtml).toContain(".avatarOff .avName");
    expect(webviewHtml).toContain(".avatarOff .avSub");
    expect(webviewHtml).toContain("function initialsForName(name)");
    expect(webviewHtml).toContain("function hueForName(name)");
    expect(webviewHtml).toContain('wrap.className = "avatarOff"');
    expect(webviewHtml).toContain('circle.className = "avCircle"');
    expect(webviewHtml).toContain("circle.textContent = initialsForName(displayName)");
    expect(webviewHtml).toContain("const hue = hueForName(displayName)");
    expect(webviewHtml).toContain('label.textContent = "Kamera av"');
    expect(webviewHtml).toContain('renderCameraOffAvatar(rec.ph, state.localDisplayName || "Du")');
    expect(webviewHtml).toContain("renderCameraOffAvatar(rec.ph, name)");
  });

  test("per-peer connection quality polls getStats and updates tile badge and details", () => {
    expect(webviewHtml).toContain("const QUALITY_POLL_MS = 2000;");
    expect(webviewHtml).toContain("async function pollPeerQuality(peerId)");
    expect(webviewHtml).toContain("pc.getStats()");
    expect(webviewHtml).toContain("function startQualityPolling()");
    expect(webviewHtml).toContain("function stopQualityPolling()");
    expect(webviewHtml).toContain("watchPeerConnection(conn.peerConnection, remotePeerId)");
    expect(webviewHtml).toContain("qBadge.className = \"qbadge\"");
    expect(webviewHtml).toContain("qDetails.className = \"qDetails\"");
    expect(webviewHtml).toContain('data-q');
    expect(webviewHtml).toContain("computeIntervalPacketLossPct(prev.counters, totals)");
    expect(webviewHtml).toContain('"Anslutningskvalitet: "');
    expect(webviewHtml).toContain("function classifyConnectionQuality(input)");
  });
});
