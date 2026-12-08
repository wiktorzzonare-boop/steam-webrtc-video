# Steam WebRTC Video (Millennium plugin)

Peer-to-peer voice/video/screen sharing for Steam Friends chat (Millennium, SharedJSContext).

## Features

- Native-feeling **Videosamtal** button in Steam Friends chat composer.
- Single invite message: `[SteamWebRTC] Videosamtal startat (Rum: <roomId>)`.
- Live invite button: **Anslut till videosamtal**; dead/old invites (>15 min) show **Samtalet avslutat**.
- Full-mesh multi-party rooms (PeerJS/WebRTC, STUN configured) with coordinator handoff when host leaves.
- Overlay: local camera (`Du`, mirrored), remote cameras, separate screen-share tiles.
- Fullscreen toggle + `Esc`, idle HUD/cursor auto-hide in fullscreen.
- Per-tile menu: spotlight/rutnät, local mute, 0–100% volume, quick chat.
- Live 4-bar signal (RTCPeerConnection stats), active-speaker highlight, MM:SS timer.
- Live mic/camera switching (`replaceTrack()`), speaker output (`setSinkId()` when supported).
- Invite-more-friends picker, Web Audio chimes, shortcuts `M`/`V`/`F`.

## Security / reliability notes

- Room IDs: 12-char cryptographic hex (`crypto.getRandomValues`).
- No peer-supplied HTML injection (`textContent` only); incoming signaling payloads are schema/type-validated.
- STUN: `stun:stun.l.google.com:19302`, `stun:stun.cloudflare.com:3478` (optional TURN constants in `frontend/webrtcRoom.ts`).
- Cleanup on hangup/popup unload: tracks, PeerJS peers/conns, timers, AudioContexts, overlay DOM.

## Build

```bash
bun install
bun run build
```

Output: Millennium plugins folder (`.star`), see build log.

## Steam CEF flags (required for camera/mic/screen share)

### Linux (SteamOS / Arch / Bazzite)

```bash
./scripts/setup-linux.sh
```

Idempotent. Detects Steam roots (including Flatpak `~/.var/app/com.valvesoftware.Steam/...`), patches `steamrt64/steamwebhelper.sh`, installs `~/.local/bin/steam` wrapper, and ensures:
- `--use-fake-ui-for-media-stream`
- `--enable-usermedia-screen-capturing`
- `--auto-select-desktop-capture-source=Entire screen`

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

Also copies the plugin `.star` to Steam `plugins` when found.

## Notes

- Signaling uses PeerJS public broker; media is P2P WebRTC (no SFU). Best for small groups.
- Screen capture tries `getDisplayMedia` first, then CEF desktop `getUserMedia` fallback.
- `Chatta`/invite-send prefers native Steam APIs when exposed; falls back to DOM automation.
