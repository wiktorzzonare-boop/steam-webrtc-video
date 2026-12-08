/**
 * Steam desktop chat runs inside about:blank popups spawned by SharedJSContext
 * (steamloopback.host). The actual chat injection/PeerJS logic lives in
 * frontend/index.tsx so it can access g_PopupManager and attach to those popups.
 *
 * This webkit preload remains as a minimal fallback for webview contexts
 * (e.g. steamcommunity.com/chat) where it is loaded directly.
 */
export default function webkitMain(): void {
  console.log("[SteamWebRTC] Webkit preload loaded:", window.location.href);
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => webkitMain());
  } else {
    webkitMain();
  }
}
