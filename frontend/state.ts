import type { PopupWindow, WinContext } from "./types";

export { DEFAULT_WEB_CLIENT_BASE_URL } from "./roomLogic";

export function getWinContext(win: PopupWindow): WinContext {
  if (!win.__steamWebRTC) {
    win.__steamWebRTC = {
      callState: null,
      observer: null,
      attached: false,
      chatIdentifier: "unknown-chat",
      overlayCleanup: null,
      overlayRoot: null,
      isPoppedOut: false,
      attachedAt: Date.now(),
      suppressInviteAlertsUntil: Date.now() + 3000,
      processedInviteSigs: new Set<string>(),
      localDisplayNameCache: null,
      isJoining: false,
    };
  }
  return win.__steamWebRTC;
}
