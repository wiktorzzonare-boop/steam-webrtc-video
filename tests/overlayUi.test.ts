import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const callOverlay = readFileSync(join(root, "frontend", "callOverlay.ts"), "utf8");
const webviewHtml = readFileSync(join(root, "webview", "index.html"), "utf8");

describe("pop-out header app-region drag (Wayland/CEF)", () => {
  test("header declares -webkit-app-region drag while popped out", () => {
    expect(callOverlay).toContain("function setHeaderAppRegion(header: HTMLDivElement, poppedOut: boolean)");
    expect(callOverlay).toMatch(/poppedOut \? "drag" : "no-drag"/);
    expect(callOverlay).toContain('header.style.setProperty("-webkit-app-region", region)');
    expect(callOverlay).toContain('header.style.setProperty("app-region", region)');
  });

  test("interactive header controls explicitly opt out with no-drag", () => {
    expect(callOverlay).toMatch(/querySelectorAll<HTMLElement>\("button, select, input"\)/);
    expect(callOverlay).toContain('node.style.setProperty("-webkit-app-region", "no-drag")');
    expect(callOverlay).toContain('node.style.setProperty("app-region", "no-drag")');
  });

  test("app-region is toggled on pop-out and dock-back", () => {
    expect(callOverlay).toContain("setHeaderAppRegion(header, true)");
    expect(callOverlay).toContain("setHeaderAppRegion(header, false)");
  });

  test("the moveBy popup drag fallback is kept for X11/Windows", () => {
    expect(callOverlay).toContain("pw.moveBy(dx, dy)");
    expect(callOverlay).toContain("computePopupMove(startScreenX, startScreenY");
  });
});

describe("self-healing UI watchdog", () => {
  test("a 1000 ms watchdog remounts a detached docked overlay", () => {
    expect(callOverlay).toMatch(/win\.setInterval\(\(\) => \{[\s\S]{0,1200}\}, 1000\)/);
    expect(callOverlay).toContain("const rootEl = ctx.overlayRoot;");
    expect(callOverlay).toContain("if (!rootEl || rootEl.isConnected) return;");
    expect(callOverlay).toContain("body.appendChild(rootEl);");
    // Media is re-bound without touching PeerJS or tracks.
    expect(callOverlay).toContain("rebindVideos(rt);");
    expect(callOverlay).toContain("rebindGridObserver(rt);");
  });

  test("the watchdog docks back when the pop-out window is closed", () => {
    expect(callOverlay).toContain("if (ctx.isPoppedOut) {");
    expect(callOverlay).toContain("if (popoutWin && popoutWin.closed) doDockBack();");
  });

  test("the watchdog interval is cleared during overlay cleanup", () => {
    expect(callOverlay).toContain("const watchdogTimer = win.setInterval(");
    expect(callOverlay).toContain("win.clearInterval(watchdogTimer)");
  });
});

describe("web guest speaking indicator", () => {
  test("speaking tiles get a bright green glow via the .speaking CSS rule", () => {
    expect(webviewHtml).toContain(".tile.speaking{");
    expect(webviewHtml).toMatch(/\.tile\.speaking\{[^}]*#7ed957[^}]*\}/);
  });

  test("local and remote streams are metered at ~80 ms with a ~300 ms hold", () => {
    expect(webviewHtml).toContain("ensureAudioMeter(\"local\", state.localStream)");
    expect(webviewHtml).toContain("ensureAudioMeter(remotePeerId, remoteStream)");
    expect(webviewHtml).toMatch(/meterTimer = setInterval\(\(\) => \{[\s\S]{0,700}\}, 80\)/);
    expect(webviewHtml).toContain("const SPEAKING_HOLD_MS = 300;");
    expect(webviewHtml).toContain("speakingHold.set(peerId, now)");
  });

  test("speaking class is toggled per participant tile and cleaned up on leave", () => {
    expect(webviewHtml).toContain('rec.tile.classList.toggle("speaking", held)');
    expect(webviewHtml).toContain("speakingHold.clear()");
    expect(webviewHtml).toContain("speakingHold.delete(peerId)");
    expect(webviewHtml).toContain("rec.tile.classList.remove(\"speaking\")");
  });
});
