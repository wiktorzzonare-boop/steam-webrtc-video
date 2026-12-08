import type { PopupWindow, WinContext } from "./types";

export function getWinContext(win: PopupWindow): WinContext {
  if (!win.__steamWebRTC) {
    win.__steamWebRTC = {
      callState: null,
      observer: null,
      attached: false,
      chatIdentifier: "unknown-chat",
      overlayCleanup: null,
      attachedAt: Date.now(),
      suppressInviteAlertsUntil: Date.now() + 3000,
      processedInviteSigs: new Set<string>(),
      localDisplayNameCache: null,
      isJoining: false,
    };
  }
  return win.__steamWebRTC;
}
