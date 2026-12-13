import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const webviewHtml = readFileSync(join(root, "webview", "index.html"), "utf8");

describe("web guest speaking indicator", () => {
  test("speaking tiles get a bright green glow via the .speaking CSS rule", () => {
    expect(webviewHtml).toContain(".tile.speaking{");
    expect(webviewHtml).toMatch(/\.tile\.speaking\{[^}]*#7ed957[^}]*\}/);
  });

  test("local and remote streams are metered at ~80 ms with a ~300 ms hold", () => {
    expect(webviewHtml).toContain('ensureAudioMeter("local", state.localStream)');
    expect(webviewHtml).toContain("ensureAudioMeter(remotePeerId, remoteStream)");
    expect(webviewHtml).toMatch(/meterTimer = setInterval\(\(\) => \{[\s\S]{0,700}\}, 80\)/);
    expect(webviewHtml).toContain("const SPEAKING_HOLD_MS = 300;");
    expect(webviewHtml).toContain("speakingHold.set(peerId, now)");
  });

  test("speaking class is toggled per participant tile and cleaned up on leave", () => {
    expect(webviewHtml).toContain('rec.tile.classList.toggle("speaking", held)');
    expect(webviewHtml).toContain("speakingHold.clear()");
    expect(webviewHtml).toContain("speakingHold.delete(peerId)");
    expect(webviewHtml).toContain('rec.tile.classList.remove("speaking")');
  });
});
