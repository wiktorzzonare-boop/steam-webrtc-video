# Steam WebRTC Video (standalone web app)

Peer-to-peer voice/video/screen sharing that runs entirely in the browser. No install,
no plugin — just open the page and join a room.

## Quick start

1. Open the published guest: **https://wiktorzzonare-boop.github.io/steam-webrtc-video/**
2. Create or join a room by pasting an invite link (`[SteamWebRTC] Videosamtal (Rum: <id>)`).
3. Share your mic, camera and screen with other participants in the same room.

Works on any modern browser over HTTPS (Chrome, Edge, Firefox, Safari). The UI is Swedish.

## Features

- **Full-mesh WebRTC rooms** over PeerJS — no server-side media relay.
- **Voice isolation** for outgoing audio: high/low-pass filtering, presence boost,
  noise gate and limiter (toggleable, persisted in `localStorage`).
- **Quality presets**: 720p / 1080p / Källa (4K) for camera; per-peer incoming quality
  control (0 / 360 / 480 / 720).
- **Screen sharing** with automatic fallback to legacy desktop capture on transient errors.
- **In-room chat** with sanitized, impersonation-proof packets.
- **Responsive grid layout** that fills the viewport; speaking-indicator glow per tile.

## Development

```bash
bun install          # install dependencies (peerjs + typescript)
bun test             # run all tests
bunx tsc --noEmit   # typecheck
bun run build        # sync webview/index.html → docs/index.html (+ .nojekyll)
cmp docs/index.html webview/index.html   # verify byte-identical copy
```

The guest client is a single self-contained HTML file (`webview/index.html`) with no
build step. `docs/index.html` is the generated GitHub Pages copy and must stay
byte-identical — never edit it by hand.

## Architecture

| Path | Role |
|---|---|
| `webview/index.html` | Standalone browser guest client (single file, source of truth). |
| `docs/index.html` | Generated GitHub Pages copy. Never edit by hand. |
| `src/roomLogic.ts` | Pure helpers: geometry, room-id validation, invite parsing, grid layout. |
| `src/webrtcRoom.ts` | PeerJS room logic: join/leave, mesh connections, tracks. |
| `src/audioFilter.ts` | Web Audio voice isolation graph. |
| `src/chatMessage.ts` | Chat packet schema and sanitization. |
| `src/types.ts` | Shared types. |
| `scripts/sync-docs.ts` | Copies the guest into `docs/`. |
| `tests/*.test.ts` | Bun tests (pure logic + source contracts). |

## Security notes

- Peer-supplied strings (chat text, display names, room ids) are rendered with
  `textContent` only — never `innerHTML`.
- Chat packets are validated and sender identity is pinned to the authenticated
  DataConnection peer id.
- Room IDs are validated before use; invite text is parsed defensively.

## License

See repository for details.
