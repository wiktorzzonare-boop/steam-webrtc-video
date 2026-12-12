import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const webrtcRoomSrc = readFileSync(join(root, "frontend", "webrtcRoom.ts"), "utf8");
const webviewHtml = readFileSync(join(root, "webview", "index.html"), "utf8");

describe("media-state packet validation (plugin)", () => {
  test("strictly coerces micMuted/cameraOn with === true", () => {
    // Only the literal boolean true is accepted; missing fields, strings
    // ("true"), numbers and objects coerce to false instead of leaking truthy.
    expect(webrtcRoomSrc).toContain("const micMuted = msg.micMuted === true;");
    expect(webrtcRoomSrc).toContain("const cameraOn = msg.cameraOn === true;");
  });

  test("ignores packets from unknown peers instead of resurrecting them", () => {
    // Sender identity is pinned to the authenticated DataConnection peer id
    // (fromPeerId); the packet carries no self-reported peer id field.
    expect(webrtcRoomSrc).toContain("const p = state.participants.get(fromPeerId);");
    expect(webrtcRoomSrc).toMatch(/if \(type === "media-state"\) \{[\s\S]{0,500}if \(!p\) return;/);
  });

  test("skips redundant notifications when the reported state is unchanged", () => {
    expect(webrtcRoomSrc).toContain("if (p.audioMuted === micMuted && p.videoMuted === !cameraOn) return;");
    expect(webrtcRoomSrc).toContain("p.audioMuted = micMuted;");
    expect(webrtcRoomSrc).toContain("p.videoMuted = !cameraOn;");
  });

  test("derives the outgoing packet from local track state", () => {
    expect(webrtcRoomSrc).toContain(
      'function localMediaStatePacket(state: CallState): { type: "media-state"; micMuted: boolean; cameraOn: boolean }'
    );
    // micMuted = no enabled audio track; cameraOn = at least one enabled video track.
    expect(webrtcRoomSrc).toContain("micMuted: !audio.some((t) => t.enabled), cameraOn: video.some((t) => t.enabled)");
  });
});

describe("media-state packet validation (web guest)", () => {
  test("strictly coerces micMuted/cameraOn with === true", () => {
    expect(webviewHtml).toContain("const micMuted = data.micMuted === true;");
    expect(webviewHtml).toContain("const cameraOn = data.cameraOn === true;");
  });

  test("ignores packets from unknown peers instead of resurrecting them", () => {
    expect(webviewHtml).toMatch(
      /if \(type === "media-state"\) \{[\s\S]{0,700}state\.participants\.get\(fromPeerId\);[\s\S]{0,80}if \(!p\) return;/
    );
  });

  test("skips redundant refreshes when the reported state is unchanged", () => {
    expect(webviewHtml).toContain("if (p.micMuted === micMuted && p.cameraOff === !cameraOn) return;");
    expect(webviewHtml).toContain("p.micMuted = micMuted;");
    expect(webviewHtml).toContain("p.cameraOff = !cameraOn;");
  });

  test("derives the local payload from track state", () => {
    expect(webviewHtml).toContain(
      'return { type: "media-state", micMuted: audio.length === 0 || audio.every(t => !t.enabled), cameraOn: video.some(t => t.enabled) };'
    );
  });
});

describe("web guest settings pop and mute/camera-off indicators", () => {
  test("settingsPop popover exists, is hidden by default and toggled from the settings button", () => {
    expect(webviewHtml).toContain('<div class="settingsPop" id="settingsPop">');
    expect(webviewHtml).toContain(".settingsPop{display:none;");
    expect(webviewHtml).toContain(".settingsPop.open{display:flex}");
    expect(webviewHtml).toContain('const settingsPop = $("settingsPop");');
    expect(webviewHtml).toContain('settingsBtn.onclick = (e) => { e.stopPropagation(); settingsPop.classList.toggle("open"); };');
  });

  test("settings popover closes on outside pointerdown and Escape", () => {
    expect(webviewHtml).toMatch(/pointerdown[\s\S]{0,240}settingsPop\.classList\.remove\("open"\)/);
    expect(webviewHtml).toMatch(/keydown[\s\S]{0,120}e\.key === "Escape"[\s\S]{0,160}settingsPop\.classList\.remove\("open"\)/);
  });

  test("camera-off placeholder is labelled 'Kamera av'", () => {
    expect(webviewHtml).toContain('label.textContent = "Kamera av";');
  });

  test("mutedBadge shows the Swedish mute state and syncs with track/packet state", () => {
    // Created hidden, labelled "Tystad", carried on every tile record.
    expect(webviewHtml).toContain(
      'const mutedBadge = document.createElement("div"); mutedBadge.className = "badge"; mutedBadge.textContent = "Tystad"; mutedBadge.style.display = "none";'
    );
    expect(webviewHtml).toContain("return { key, peerId, kind, tile, video, ph, nameEl, mutedBadge, menu, bigBtn };");
    // Toggled by the per-tile mute button and cleared when volume is raised.
    expect(webviewHtml).toContain('mutedBadge.style.display = video.muted ? "block" : "none";');
    expect(webviewHtml).toMatch(/vol\.oninput[\s\S]{0,240}mutedBadge\.style\.display = "none"/);
    // Synced from local track state and from remote media-state packets.
    expect(webviewHtml).toContain('rec.mutedBadge.style.display = micOn ? "none" : "block";');
    expect(webviewHtml).toContain('rec.mutedBadge.style.display = p.micMuted ? "block" : "none";');
  });
});
