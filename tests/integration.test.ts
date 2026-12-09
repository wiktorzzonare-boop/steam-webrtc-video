import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const linuxScript = join(root, "scripts", "setup-linux.sh");
const windowsScript = join(root, "scripts", "setup-windows.ps1");
const webrtcRoomSrc = readFileSync(join(root, "frontend", "webrtcRoom.ts"), "utf8");

describe("shell scripts", () => {
  test("setup-linux.sh passes bash syntax validation", () => {
    expect(existsSync(linuxScript)).toBe(true);
    const result = Bun.spawnSync(["bash", "-n", linuxScript], { stdout: "pipe", stderr: "pipe" });
    const stderr = new TextDecoder().decode(result.stderr);
    expect(stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("setup-windows.ps1 is a non-empty PowerShell script with required CEF flags", () => {
    expect(existsSync(windowsScript)).toBe(true);
    const text = readFileSync(windowsScript, "utf8");
    expect(text.length).toBeGreaterThan(200);
    expect(text).toContain("cef-enable-media-stream");
    expect(text).toContain("cef-use-fake-ui-for-media-stream");
    // Very small balance check catches truncated files even without pwsh.
    const opens = (text.match(/[{(]/g) || []).length;
    const closes = (text.match(/[})]/g) || []).length;
    expect(Math.abs(opens - closes)).toBeLessThan(5);
  });

  const pwsh = Bun.which("pwsh") || Bun.which("powershell");
  if (pwsh) {
    test("setup-windows.ps1 parses without PowerShell syntax errors", () => {
      const command = [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('" +
          windowsScript.replace(/'/g, "''") +
          "', [ref]$null, [ref]$errors) | Out-Null; if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }",
      ];
      const result = Bun.spawnSync([pwsh, ...command], { stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).toBe(0);
    });
  } else {
    test.skip("setup-windows.ps1 parses without PowerShell syntax errors (pwsh unavailable)", () => {});
  }
});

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
    expect(webviewHtml).toMatch(/safePeerId[\s\S]{0,120}\[a-zA-Z0-9:_-\]/);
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
    expect(webviewHtml).toMatch(/#\\\/\?\(\[a-zA-Z0-9_-\]\{8,64\}\)/);
    expect(webviewHtml).toMatch(/\[\?&\]\(\?:r\|room\)=/);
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

describe("steam overlay hardening", () => {
  const frontend = join(root, "frontend");
  const callOverlay = readFileSync(join(frontend, "callOverlay.ts"), "utf8");
  const webrtcRoom = readFileSync(join(frontend, "webrtcRoom.ts"), "utf8");
  const state = readFileSync(join(frontend, "state.ts"), "utf8");

  test("overlay removes window and devicechange listeners on cleanup", () => {
    expect(callOverlay).toContain('removeEventListener("resize", rt.resizeHandler)');
    expect(callOverlay).toContain('removeEventListener?.("devicechange", rt.deviceChangeHandler)');
    expect(callOverlay).toContain("__swCamAutoSwitched");
  });

  test("joinRoom tears down local peer when signaling never opens", () => {
    expect(webrtcRoom).toMatch(/try\s*\{\s*await waitForOpen\(localPeer, 10000\);\s*\}\s*catch/);
    expect(webrtcRoom).toContain("hangupCall(state);");
  });

  test("post-hangup callbacks are ignored", () => {
    expect(webrtcRoom).toContain("if (state.intentionalHangup) return;");
  });

  test("state re-exports the default web client base URL", () => {
    expect(state).toContain('export { DEFAULT_WEB_CLIENT_BASE_URL } from "./roomLogic";');
  });

  test("Windows setup expands the ProgramFiles(x86) environment variable", () => {
    const text = readFileSync(windowsScript, "utf8");
    expect(text).not.toContain('"$env:ProgramFiles(x86)\\Steam"');
    expect(text).toContain('"${env:ProgramFiles(x86)}\\Steam"');
  });
});
