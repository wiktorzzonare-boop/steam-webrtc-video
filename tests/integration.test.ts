import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

  test("pop-out uses about:blank across Steam window contexts and docks back", () => {
    expect(callOverlay).toContain("openStandaloneWindow");
    expect(callOverlay).toContain("about:blank");
    expect(callOverlay).toContain('"SteamWebRTCCall"');
    // `popup=yes` may only appear in the explanatory comment, never as an
    // actual window feature passed to window.open().
    expect(callOverlay).not.toContain("popup=yes,");
    expect(callOverlay).toContain("width=980,height=700,resizable=yes");
    expect(callOverlay).toContain("win.opener");
    expect(callOverlay).toContain('addEventListener("beforeunload"');
    expect(callOverlay).toContain('addEventListener("pagehide"');
    expect(callOverlay).toContain("rebindGridObserver(rt)");
    expect(callOverlay).toContain("rebindVideos(rt)");
  });

  test("web guests get the in-room chat instead of a broken direct-message action", () => {
    expect(callOverlay).toContain("isGuest");
    expect(callOverlay).toContain('"Chatta i rummet"');
    expect(callOverlay).toContain("rt.openRoomChat?.()");
    expect(callOverlay).not.toContain("Kunde inte skicka till Gäst");
  });

  test("Windows setup expands the ProgramFiles(x86) environment variable", () => {
    const text = readFileSync(windowsScript, "utf8");
    expect(text).not.toContain('"$env:ProgramFiles(x86)\\Steam"');
    expect(text).toContain('"${env:ProgramFiles(x86)}\\Steam"');
  });
});

describe("voice isolation, in-room chat and screen-share fallback", () => {
  const webviewHtml = readFileSync(join(root, "webview", "index.html"), "utf8");

  test("overlay and web guest expose a persisted voice-isolation toggle", () => {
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
    const audioFilter = readFileSync(join(root, "frontend", "audioFilter.ts"), "utf8");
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

describe("setup-linux.sh legacy patch cleanup", () => {
  const scriptText = readFileSync(linuxScript, "utf8");

  test("ships a cleanup pass that removes old EXTRA_ARGS blocks", () => {
    expect(scriptText).toContain("cleanup_legacy_patch");
    expect(scriptText).toContain('EXTRA_ARGS=()');
    expect(scriptText).toContain("legacy flag block");
    // The unified snippet must remain the only patch mechanism.
    expect(scriptText).toContain("SNIPPET=$(cat <<'SNIP'");
  });

  test("re-running the setup removes legacy blocks and stays idempotent", () => {
    const home = mkdtempSync(join(tmpdir(), "swv-setup-"));
    try {
      const helperDir = join(home, ".local", "share", "Steam", "steamrt64");
      mkdirSync(helperDir, { recursive: true });
      const helper = join(helperDir, "steamwebhelper.sh");
      const legacy = [
        "#!/usr/bin/env bash",
        "EXTRA_ARGS=()",
        "for f in \"$@\"; do",
        "  case \" $* \" in *--enable-features=*WebRTCPipeWireCapturer*) ;; *) EXTRA_ARGS+=(\"--enable-features=WebRTCPipeWireCapturer\") ;; esac",
        "done",
        "if [ ${#EXTRA_ARGS[@]} -gt 0 ]; then set -- \"${EXTRA_ARGS[@]}\" \"$@\"; fi",
        "exec /usr/bin/steam \"$@\"",
        "",
      ].join("\n");
      writeFileSync(helper, legacy);
      chmodSync(helper, 0o755);

      const env = { ...process.env, HOME: home, XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "" };
      const run = () => Bun.spawnSync(["bash", linuxScript], { stdout: "pipe", stderr: "pipe", env });
      const first = run();
      expect(first.exitCode).toBe(0);
      const afterFirst = readFileSync(helper, "utf8");
      expect(afterFirst).not.toContain("EXTRA_ARGS=()");
      expect(afterFirst).not.toContain("EXTRA_ARGS+=(");
      expect(afterFirst.match(/# --- Steam WebRTC Video: flag normalization ---/g)?.length).toBe(1);
      expect(existsSync(join(home, ".local", "bin", "steam"))).toBe(true);

      const second = run();
      expect(second.exitCode).toBe(0);
      const afterSecond = readFileSync(helper, "utf8");
      // Idempotent: the snippet is not inserted twice on re-run.
      expect(afterSecond).toBe(afterFirst);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("setup-linux.sh flag normalization snippet", () => {
  const scriptText = readFileSync(linuxScript, "utf8");

  // Extracts the heredoc-defined SNIPPET (the first <<'SNIP' ... SNIP block in
  // the file; the generated ~/.local/bin/steam wrapper embeds a second copy).
  function extractSnippet(): string {
    const lines = scriptText.split("\n");
    const start = lines.findIndex((l) => l.startsWith("SNIPPET=$(cat <<'SNIP'"));
    expect(start).toBeGreaterThanOrEqual(0);
    let end = -1;
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i] === "SNIP") { end = i; break; }
    }
    expect(end).toBeGreaterThan(start);
    return lines.slice(start + 1, end).join("\n");
  }

  function runSnippet(args: string[], env: Record<string, string>): string[] {
    const snippet = extractSnippet();
    const quoted = args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
    const script = `set -- ${quoted}\n${snippet}\nprintf '%s\\n' "$@"`;
    const result = Bun.spawnSync(["bash", "-c", script], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    expect(result.exitCode).toBe(0);
    return new TextDecoder().decode(result.stdout).split("\n").filter((l) => l.length > 0);
  }

  test("snippet merges WebRTCPipeWireCapturer into existing --enable-features on X11", () => {
    const out = runSnippet(["--enable-features=PlatformHEVCDecoderSupport"], { XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "" });
    expect(out).toContain("--enable-features=PlatformHEVCDecoderSupport,WebRTCPipeWireCapturer");
    expect(out).toContain("--auto-select-desktop-capture-source=Entire screen");
    expect(out).toContain("--use-fake-ui-for-media-stream");
    expect(out).toContain("--enable-usermedia-screen-capturing");
  });

  test("snippet drops --auto-select-desktop-capture-source on Wayland", () => {
    const out = runSnippet(
      ["--enable-features=PlatformHEVCDecoderSupport", "--auto-select-desktop-capture-source=Entire screen"],
      { XDG_SESSION_TYPE: "wayland" }
    );
    expect(out).toContain("--enable-features=PlatformHEVCDecoderSupport,WebRTCPipeWireCapturer");
    expect(out.some((l) => l.startsWith("--auto-select-desktop-capture-source"))).toBe(false);
  });

  test("snippet handles empty args and never duplicates the capturer flag", () => {
    const out = runSnippet([], { XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "" });
    expect(out).toContain("--enable-features=WebRTCPipeWireCapturer");
    const dup = runSnippet(["--enable-features=WebRTCPipeWireCapturer,PlatformHEVCDecoderSupport"], { XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "" });
    expect(dup.filter((l) => l === "--enable-features=WebRTCPipeWireCapturer,PlatformHEVCDecoderSupport").length).toBe(1);
  });

  test("snippet merges every --enable-features argument", () => {
    const out = runSnippet(["--enable-features=Aaa", "--enable-features=PlatformHEVCDecoderSupport"], { XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "" });
    const featureLines = out.filter((l) => l.startsWith("--enable-features="));
    expect(featureLines.length).toBeGreaterThan(0);
    for (const line of featureLines) {
      expect(line).toContain("WebRTCPipeWireCapturer");
    }
  });
});
