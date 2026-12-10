# Steam WebRTC Video (Millennium plugin)

Peer-to-peer voice/video/screen sharing for Steam Friends chat (Millennium, SharedJSContext).

## Quick start (new users)

1. **Install the plugin** (Steam client users):
   - Linux: `bun install && bun run build`, then `./scripts/setup-linux.sh`, restart Steam fully.
   - Windows: `bun install && bun run build`, then `powershell -ExecutionPolicy Bypass -File .\scripts\setup-windows.ps1`, restart Steam fully.
2. **Start a call**: open a Friends chat, click **Videosamtal**, share the invite message
   (`[SteamWebRTC] Videosamtal (Rum: <id>)`) with your friend.
3. **Join**: click **Anslut till videosamtal** on the invite message. Invites older than
   15 minutes show **Samtalet avslutat**.
4. **Friends without the plugin** can join from any browser: paste the invite link into the
   web guest (see [Web guest](#web-guest-zero-install) below).

Works on Windows 10/11, Linux X11/Wayland (including Flatpak Steam) and SteamOS.
The plugin UI is in Swedish; the web guest is too.

## Features

- Native-feeling **Videosamtal** button in Steam Friends chat composer.
- Single invite message: `[SteamWebRTC] Videosamtal (Rum: <roomId>)` (plus an optional web guest link).
- Live invite button: **Anslut till videosamtal**; dead/old invites (>15 min) show **Samtalet avslutat**.
- Full-mesh multi-party rooms (PeerJS/WebRTC, STUN configured) with coordinator handoff when host leaves.
- Overlay: local camera (`Du`, mirrored), remote cameras, separate screen-share tiles.
- **Eget fönster** pop-out window (docks back automatically) and minimizable docked bar.
- **Röstisolering** (Discord-style): CEF DSP + Web Audio high-pass/low-pass, presence boost, speech-band noise gate and limiter, toggled live with `replaceTrack()`.
- **Rumschatt** over PeerJS DataChannels with unread badge (Steam overlay + web guest).
- Fullscreen toggle + `Esc`, idle HUD/cursor auto-hide in fullscreen.
- Per-tile menu: spotlight/rutnät, local mute, 0–100% volume, quick chat (falls back to Rumschatt for web guests).
- Live 4-bar signal (RTCPeerConnection stats), active-speaker highlight, MM:SS timer.
- Live mic/camera switching (`replaceTrack()`), speaker output (`setSinkId()` when supported).
- Invite-more-friends picker, Web Audio chimes, shortcuts `M`/`V`/`F`.

## Security / reliability notes

- Room IDs: 16-char cryptographic hex (`crypto.getRandomValues`) by default; legacy 12-char hex and 8–32 char safe IDs are still accepted when joining.
- No peer-supplied HTML injection (`textContent` only); incoming signaling payloads and chat packets are schema/type-validated.
- Chat: max 500 characters, control characters stripped, sender id pinned to the authenticated DataConnection peer (no impersonation), 300-row render cap.
- STUN: `stun:stun.l.google.com:19302`, `stun:stun.cloudflare.com:3478` (optional TURN constants in `frontend/webrtcRoom.ts`).
- Cleanup on hangup/popup unload: tracks, PeerJS peers/conns, timers, AudioContexts, overlay DOM.
- Screen sharing tries `getDisplayMedia({video:true})` first, then CEF `getUserMedia({video:{mandatory:{chromeMediaSource:"desktop"}}})` on `NotReadableError`/`AbortError`/`OverconstrainedError` (never on `NotAllowedError`, since that means the user cancelled).
- Voice isolation can be turned off at any time; the raw microphone track is preserved so switching back never re-prompts for permission.

## Web guest (zero install)

`webview/index.html` is a standalone browser client. `bun run build` / `bun run sync:docs` publishes an identical copy to `docs/index.html` (e.g. GitHub Pages). The invite dialog has a **Webblänk** field; the base URL is stored locally (`steamwebrtc.webInviteBaseUrl`) and has no hardcoded default. Leave it empty to share only the Steam invite text.

## Build

```bash
bun install
bun run build
```

Output: Millennium plugins folder (`.star`), see build log.

## Steam CEF flags (required for camera/mic/screen share)

### Linux (SteamOS / Arch / Bazzite / Debian / Ubuntu / Flatpak Steam)

```bash
./scripts/setup-linux.sh
```

Idempotent. Detects Steam roots (including Flatpak `~/.var/app/com.valvesoftware.Steam/...`), patches `steamrt64/steamwebhelper.sh`, installs `~/.local/bin/steam` wrapper, and ensures:
- `--use-fake-ui-for-media-stream`
- `--enable-usermedia-screen-capturing`
- `--auto-select-desktop-capture-source=Entire screen` (X11 only)
- `WebRTCPipeWireCapturer` merged into the last `--enable-features` (X11 + Wayland)

Re-running the script removes legacy flag blocks left by older versions, so only the unified normalization snippet remains. On Wayland, leave `--auto-select-desktop-capture-source` out and select the screen in the xdg-desktop-portal picker.

Restart Steam fully after running.

### Windows

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-windows.ps1
```

Idempotent. Creates/updates a Desktop shortcut with:
- `-cef-enable-media-stream`
- `-cef-use-fake-ui-for-media-stream`
- `-cef-enable-usermedia-screen-capturing`
- `-cef-auto-select-desktop-capture-source="Entire screen"`

Also copies the plugin `.star` to Millennium's `%LOCALAPPDATA%\millennium\plugins` when found. Pass `-SteamPath` if Steam is installed in a non-standard location.

## Notes

- Signaling uses PeerJS public broker; media is P2P WebRTC (no SFU). Best for small groups.
- Screen capture tries `getDisplayMedia` first, then CEF desktop `getUserMedia` fallback.
- `Chatta`/invite-send prefers native Steam APIs when exposed; falls back to DOM automation.

## Repository structure

- `frontend/` — Millennium plugin source (TypeScript/React): overlay UI, WebRTC room,
  voice isolation, chat bridge. See `AGENTS.md` for the file-by-file map.
- `webview/index.html` — standalone browser guest client (no install, no build step).
- `docs/index.html` — generated GitHub Pages copy of the guest (do not edit).
- `scripts/` — idempotent setup helpers for Linux (`setup-linux.sh`) and Windows
  (`setup-windows.ps1`), plus `sync-docs.ts`.
- `tests/` — Bun test suite (pure logic + source contracts).
- `backend/main.lua` — minimal LuaJIT lifecycle hooks.
- `AGENTS.md` — architecture, OS matrix, portability rules and mandatory checks.

## Development

```bash
bun install
bun test          # unit + contract tests
bun run typecheck # tsc --noEmit
bun run build     # pack .star + sync docs/index.html
```

See `AGENTS.md` for the full list of mandatory checks and portability rules.
