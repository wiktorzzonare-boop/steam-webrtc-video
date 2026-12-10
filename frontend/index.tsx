import type { PopupWindow } from "./types";
import { getWinContext } from "./state";
import { injectChatControls, markHistoricalInvites, scanIncomingInvites, setVideosamtalButtonsEnabled } from "./chatBridge";
import { closeCallOverlay, recoverStaleCallState } from "./callOverlay";

function getPopupName(popup: unknown, win: PopupWindow): string {
  const p = popup as Record<string, unknown> | null;
  const candidates = [
    p?.m_strName,
    p?.m_strTitle,
    (p?.m_popup as Record<string, unknown> | undefined)?.name,
    win.name,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.length > 0) return c;
  }
  try {
    return win.location?.href || "unknown-popup";
  } catch {
    return "unknown-popup";
  }
}

function attachToChatPopup(popup: unknown): void {
  try {
    const p = popup as Record<string, unknown> | null;
    const win = (p?.m_popup || p?.window || p?.m_Window || p) as PopupWindow | null;
    if (!win || typeof win !== "object") return;
    const doc = win.document;
    if (!doc || !doc.querySelector) return;

    const hasTextarea = !!doc.querySelector("textarea");
    if (!hasTextarea) return;

    const ctx = getWinContext(win);
    const popupName = getPopupName(popup, win);

    if (!ctx.attached) {
      ctx.attached = true;
      console.log("[SteamWebRTC] Attached to chat popup:", popupName);
      markHistoricalInvites(doc);
      // Suppress alerts during initial hydration after login/tab attach.
      ctx.suppressInviteAlertsUntil = Date.now() + 3000;
    }

    injectChatControls(doc, popupName);
    scanIncomingInvites(doc, popupName);
    // Auto-clean stale call state so the Videosamtal button never stays locked.
    recoverStaleCallState(win);
    setVideosamtalButtonsEnabled(win, !(ctx.callState || ctx.overlayCleanup));

    if (!ctx.observer && doc.body) {
      let scheduled: number | null = null;
      const run = () => {
        scheduled = null;
        if (!doc.body?.isConnected) return;
        injectChatControls(doc, popupName);
        scanIncomingInvites(doc, popupName);
        recoverStaleCallState(win);
        setVideosamtalButtonsEnabled(win, !(ctx.callState || ctx.overlayCleanup));
      };
      ctx.observer = new win.MutationObserver(() => {
        if (scheduled != null) return;
        scheduled = win.setTimeout(run, 120);
      });
      ctx.observer.observe(doc.body, { childList: true, subtree: true });

      const cleanup = () => {
        if (scheduled != null) { try { win.clearTimeout(scheduled); } catch { /* ignore */ } scheduled = null; }
        try { ctx.observer?.disconnect(); } catch { /* ignore */ }
        ctx.observer = null;
        try { closeCallOverlay(win); } catch { /* ignore */ }
      };

      // Cleanup when popup goes away.
      win.addEventListener("beforeunload", cleanup);
      win.addEventListener("unload", cleanup);
    }
  } catch (err) {
    console.warn("[SteamWebRTC] Kunde inte inspektera popup:", err);
  }
}

function collectPopups(pm: unknown): unknown[] {
  const result: unknown[] = [];
  const seen = new Set<unknown>();
  const push = (v: unknown) => {
    if (!v || seen.has(v)) return;
    seen.add(v);
    result.push(v);
  };

  const m = pm as Record<string, unknown> | null;
  if (!m) return result;

  try {
    const getExisting = m.GetExistingPopups;
    if (typeof getExisting === "function") {
      const arr = (getExisting as () => unknown[]).call(m);
      if (Array.isArray(arr)) arr.forEach(push);
    }
  } catch {
    // ignore
  }

  const mapCandidates = [m.m_mapPopups, m.m_rgPopups, m.m_mapManagers];
  for (const candidate of mapCandidates) {
    if (!candidate) continue;
    try {
      if (candidate instanceof Map) {
        candidate.forEach((v) => push(v));
      } else if (typeof candidate === "object") {
        Object.values(candidate as Record<string, unknown>).forEach((v) => push(v));
      }
    } catch {
      // ignore
    }
  }

  return result;
}

function scanPopups(): void {
  const g = window as unknown as {
    g_PopupManager?: unknown;
    g_PopupManagerManager?: unknown;
  };
  const managers = [g.g_PopupManager, g.g_PopupManagerManager].filter(Boolean);
  for (const pm of managers) {
    const popups = collectPopups(pm);
    for (const popup of popups) {
      attachToChatPopup(popup);
    }
  }
}

let pollInterval: number | null = null;
const hookedManagers = new WeakSet<object>();

function hookPopupCreation(): void {
  const g = window as unknown as {
    g_PopupManager?: Record<string, unknown>;
  };
  const pm = g.g_PopupManager;
  if (!pm || typeof pm !== "object") return;
  if (hookedManagers.has(pm as object)) return;

  const hookNames = ["AddPopupCreatedCallback", "AddPopupCreatedHandler"];
  for (const name of hookNames) {
    const fn = pm[name];
    if (typeof fn !== "function") continue;
    try {
      (fn as (cb: (popup: unknown) => void) => void).call(pm, (popup: unknown) => {
        attachToChatPopup(popup);
        window.setTimeout(() => attachToChatPopup(popup), 500);
        window.setTimeout(() => attachToChatPopup(popup), 2000);
      });
      hookedManagers.add(pm as object);
      console.log("[SteamWebRTC] Hooked", name);
    } catch (err) {
      console.warn("[SteamWebRTC] Kunde inte hooka", name, err);
    }
  }
}

export default async function PluginMain(): Promise<(() => void) | void> {
  console.log("[SteamWebRTC] Frontend loaded in SharedJSContext");

  hookPopupCreation();
  scanPopups();

  // Fallback discovery (hook is primary). Kept modest to avoid unnecessary work.
  pollInterval = window.setInterval(() => {
    hookPopupCreation();
    scanPopups();
  }, 3000);

  // Millennium may call returned cleanup on plugin unload.
  return () => {
    if (pollInterval !== null) {
      window.clearInterval(pollInterval);
      pollInterval = null;
    }
    // Best-effort cleanup of any attached popup contexts.
    try {
      const g = window as unknown as { g_PopupManager?: unknown; g_PopupManagerManager?: unknown };
      for (const pm of [g.g_PopupManager, g.g_PopupManagerManager]) {
        for (const popup of collectPopups(pm)) {
          const p = popup as Record<string, unknown> | null;
          const win = (p?.m_popup || p?.window || p?.m_Window || p) as PopupWindow | null;
          if (win && typeof win === "object" && (win as PopupWindow).__steamWebRTC) {
            const ctx = (win as PopupWindow).__steamWebRTC!;
            try { ctx.observer?.disconnect(); } catch { /* ignore */ }
            ctx.observer = null;
            try { closeCallOverlay(win as PopupWindow); } catch { /* ignore */ }
          }
        }
      }
    } catch {
      // ignore
    }
  };
}
