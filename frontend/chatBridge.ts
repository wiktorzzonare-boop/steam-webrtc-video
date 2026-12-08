import type { PopupWindow } from "./types";
import { getWinContext } from "./state";
import { INVITE_PREFIX, createRoomId, extractInviteRoomId, hangupCall } from "./webrtcRoom";
import { openCallOverlay } from "./callOverlay";

const sentInvites = new Set<string>();
export const DEFAULT_WEB_CLIENT_BASE_URL = "https://wiktorzzonare.github.io/steam-webrtc-video/";
const WEB_CLIENT_BASE_URL_KEY = "steamwebrtc.webInviteBaseUrl";

function normalizeBaseUrl(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return DEFAULT_WEB_CLIENT_BASE_URL;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" && u.protocol !== "http:") return DEFAULT_WEB_CLIENT_BASE_URL;
    return u.toString();
  } catch {
    return DEFAULT_WEB_CLIENT_BASE_URL;
  }
}

export function getWebClientBaseUrl(win?: Window | null): string {
  try {
    const w = win || (typeof window !== "undefined" ? window : null);
    const raw = w?.localStorage?.getItem(WEB_CLIENT_BASE_URL_KEY);
    if (!raw) return DEFAULT_WEB_CLIENT_BASE_URL;
    return normalizeBaseUrl(raw);
  } catch {
    return DEFAULT_WEB_CLIENT_BASE_URL;
  }
}

export function setWebClientBaseUrl(win: Window | null | undefined, value: string): string {
  const normalized = normalizeBaseUrl(value);
  try { (win || window).localStorage?.setItem(WEB_CLIENT_BASE_URL_KEY, normalized); } catch { /* ignore */ }
  return normalized;
}

export function buildInviteMessage(roomId: string, win?: Window | null): string {
  const base = getWebClientBaseUrl(win);
  const url = new URL(base);
  url.searchParams.set("room", roomId);
  return `${INVITE_PREFIX} Videosamtal startat (Rum: ${roomId}) | Anslut i webbläsare: ${url.toString()}`;
}

function getChatIdentifier(doc: Document, popupName: string): string {
  const win = doc.defaultView as Window | null;
  const href = win?.location?.href || "";
  if (href && !href.startsWith("about:")) return href;
  if (popupName && popupName !== "unknown-popup") return popupName;
  const title = doc.title || "chat";
  return `${title}:${doc.querySelectorAll("textarea").length}`;
}

function isVisible(el: Element): boolean {
  const node = el as HTMLElement;
  if (!node.isConnected) return false;
  if (node.offsetParent === null && getComputedStyleSafe(node).position !== "fixed") return false;
  const rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function getComputedStyleSafe(el: HTMLElement): CSSStyleDeclaration {
  const view = el.ownerDocument.defaultView || window;
  return view.getComputedStyle(el);
}

function getActiveTextarea(doc: Document): HTMLTextAreaElement | null {
  const textareas = Array.from(doc.querySelectorAll("textarea")) as HTMLTextAreaElement[];
  const visible = textareas.filter(isVisible);
  if (visible.length === 0) return null;

  const ae = doc.activeElement as HTMLElement | null;
  if (ae && ae.tagName === "TEXTAREA" && visible.includes(ae as HTMLTextAreaElement)) {
    return ae as HTMLTextAreaElement;
  }

  visible.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
  return visible[0];
}

function dispatchNativeInput(targetWin: Window & typeof globalThis, textarea: HTMLTextAreaElement, text: string): void {
  const proto = targetWin.HTMLTextAreaElement?.prototype;
  const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined;
  if (nativeSetter) nativeSetter.call(textarea, text);
  else textarea.value = text;
  textarea.dispatchEvent(new targetWin.Event("input", { bubbles: true }));
}

function sendTextarea(targetWin: Window & typeof globalThis, textarea: HTMLTextAreaElement): void {
  textarea.dispatchEvent(
    new targetWin.KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
    })
  );
  targetWin.setTimeout(() => {
    if (textarea.value.trim().length === 0) return;
    const form = textarea.closest("form");
    const submitBtn = form?.querySelector('button[type="submit"]') as HTMLButtonElement | null;
    if (submitBtn) submitBtn.click();
  }, 120);
}

function insertAndSendInvite(doc: Document, roomId: string): boolean {
  const targetWin = (doc.defaultView as (Window & typeof globalThis)) || (window as Window & typeof globalThis);
  const textarea = getActiveTextarea(doc);
  if (!textarea) {
    console.warn("[SteamWebRTC] Ingen synlig chatt-textarea hittades.");
    return false;
  }

  const inviteText = buildInviteMessage(roomId, targetWin);
  dispatchNativeInput(targetWin, textarea, inviteText);
  textarea.focus();

  targetWin.setTimeout(() => {
    if (textarea.value.trim().length === 0) return;
    try {
      sendTextarea(targetWin, textarea);
    } catch (err) {
      console.warn("[SteamWebRTC] Kunde inte skicka inbjudan:", err);
    }
  }, 60);

  return true;
}

function findComposerAnchor(doc: Document): { container: HTMLElement; reference: HTMLElement | null } | null {
  const textarea = getActiveTextarea(doc) || (doc.querySelector("textarea") as HTMLTextAreaElement | null);
  if (!textarea) return null;

  let el: HTMLElement | null = textarea.parentElement;
  for (let i = 0; i < 7 && el; i++) {
    const hasTextarea = !!el.querySelector("textarea");
    const buttons = Array.from(el.querySelectorAll("button"));
    const otherButtons = buttons.filter((b) => !b.classList.contains("steam-webrtc-call-btn"));
    if (hasTextarea && otherButtons.length > 0) {
      return { container: el, reference: otherButtons[otherButtons.length - 1] as HTMLElement };
    }
    el = el.parentElement;
  }

  const parent = textarea.parentElement;
  if (parent) return { container: parent, reference: textarea };
  return null;
}

function createCallIcon(doc: Document): SVGSVGElement {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const path = doc.createElementNS(svgNS, "path");
  path.setAttribute("d", "M23 7l-7 5 7 5V7z");
  const rect = doc.createElementNS(svgNS, "rect");
  rect.setAttribute("x", "1");
  rect.setAttribute("y", "5");
  rect.setAttribute("width", "15");
  rect.setAttribute("height", "14");
  rect.setAttribute("rx", "2");
  rect.setAttribute("ry", "2");
  svg.appendChild(path);
  svg.appendChild(rect);
  return svg;
}

function styleCallButton(btn: HTMLButtonElement): void {
  Object.assign(btn.style, {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    padding: "6px 10px",
    marginLeft: "8px",
    backgroundColor: "#2a475e",
    color: "#c7d5e0",
    border: "1px solid #3d6c8f",
    borderRadius: "3px",
    cursor: "pointer",
    fontSize: "12px",
    fontWeight: "600",
    lineHeight: "1",
    fontFamily: '"Motiva Sans", Arial, sans-serif',
    whiteSpace: "nowrap",
    flexShrink: "0",
    flexGrow: "0",
    alignSelf: "center",
    zIndex: "50",
    pointerEvents: "auto",
    transition: "background-color 120ms ease, color 120ms ease, border-color 120ms ease",
  } as Partial<CSSStyleDeclaration>);
  btn.onmouseenter = () => {
    btn.style.backgroundColor = "#66c0f4";
    btn.style.color = "#1b2838";
    btn.style.borderColor = "#66c0f4";
  };
  btn.onmouseleave = () => {
    btn.style.backgroundColor = "#2a475e";
    btn.style.color = "#c7d5e0";
    btn.style.borderColor = "#3d6c8f";
  };
}

export function injectChatControls(doc: Document, popupName: string): void {
  const win = (doc.defaultView as PopupWindow) || (window as unknown as PopupWindow);
  const ctx = getWinContext(win);
  ctx.chatIdentifier = getChatIdentifier(doc, popupName);

  if (doc.querySelector(".steam-webrtc-call-btn")) return;

  const anchor = findComposerAnchor(doc);
  if (!anchor) return;

  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = "steam-webrtc-call-btn";
  btn.title = "Starta videosamtal";
  btn.setAttribute("aria-label", "Starta videosamtal");
  btn.appendChild(createCallIcon(doc));
  const label = doc.createElement("span");
  label.textContent = "Videosamtal";
  btn.appendChild(label);
  styleCallButton(btn);

  btn.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (ctx.callState || ctx.overlayCleanup || btn.dataset.busy === "1") return;
    btn.dataset.busy = "1";
    try {
      // Force-reset stale state if no overlay is visible (dead/stuck background call).
      if ((ctx.callState || ctx.overlayCleanup) && !win.document.getElementById("steam-webrtc-overlay")) {
        try { if (ctx.callState) hangupCall(ctx.callState); } catch { /* ignore */ }
        ctx.callState = null;
        try { ctx.overlayCleanup?.(); } catch { /* ignore */ }
        ctx.overlayCleanup = null;
      }
      const roomId = createRoomId();
      const key = `${ctx.chatIdentifier}:${roomId}`;
      if (!sentInvites.has(key)) {
        const sent = insertAndSendInvite(doc, roomId);
        if (sent) sentInvites.add(key);
      }
      void openCallOverlay(win, roomId, { mode: "host-or-join" }).catch((err) => {
        console.error("[SteamWebRTC] Kunde inte starta samtal:", err);
        setAllVideosamtalButtonsEnabled(true);
      });
    } finally {
      win.setTimeout(() => { btn.dataset.busy = "0"; }, 1000);
    }
  };

  const { container, reference } = anchor;
  if (reference && reference.parentElement === container && reference.nextSibling) {
    container.insertBefore(btn, reference.nextSibling);
  } else {
    container.appendChild(btn);
  }
}

let sharedAudioCtx: AudioContext | null = null;

function getSharedAudioContext(win: PopupWindow): AudioContext | null {
  const Ctor = (win as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
    || (win as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") sharedAudioCtx = new Ctor();
  if (sharedAudioCtx.state === "suspended") void sharedAudioCtx.resume().catch(() => undefined);
  return sharedAudioCtx;
}

export function playCallChime(win: PopupWindow, kind: "join" | "leave" | "invite"): void {
  try {
    const ctx = getSharedAudioContext(win);
    if (!ctx) return;
    const now = ctx.currentTime;
    const seq: Array<{ f: number; t: number; d: number; g: number; type?: OscillatorType }> =
      kind === "join" ? [{ f: 523.25, t: 0, d: 0.09, g: 0.035 }, { f: 783.99, t: 0.08, d: 0.14, g: 0.032 }] :
      kind === "leave" ? [{ f: 392, t: 0, d: 0.1, g: 0.03 }, { f: 261.63, t: 0.09, d: 0.16, g: 0.028 }] :
      [{ f: 659.25, t: 0, d: 0.09, g: 0.03, type: "sine" }, { f: 880, t: 0.1, d: 0.1, g: 0.03, type: "sine" }, { f: 988, t: 0.2, d: 0.18, g: 0.025, type: "sine" }];
    for (const note of seq) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = note.type || "sine";
      osc.frequency.setValueAtTime(note.f, now + note.t);
      gain.gain.setValueAtTime(0.0001, now + note.t);
      gain.gain.exponentialRampToValueAtTime(note.g, now + note.t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + note.t + note.d);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + note.t);
      osc.stop(now + note.t + note.d + 0.02);
    }
  } catch { /* ignore */ }
}

function showIncomingInviteToast(win: PopupWindow, roomId: string): void {
  const doc = win.document;
  if (doc.querySelector(`.steam-webrtc-invite-toast[data-room="${CSS.escape(roomId)}"]`)) return;
  const toast = doc.createElement("div");
  toast.className = "steam-webrtc-invite-toast";
  toast.setAttribute("data-room", roomId);
  Object.assign(toast.style, {
    position: "fixed", right: "20px", top: "20px", zIndex: "2147483647", backgroundColor: "#1b2838",
    color: "#c7d5e0", border: "1px solid #66c0f4", borderRadius: "6px", padding: "10px 12px",
    boxShadow: "0 10px 24px rgba(0,0,0,0.6)", fontFamily: '"Motiva Sans", Arial, sans-serif',
    fontSize: "12px", display: "flex", flexDirection: "column", gap: "8px", minWidth: "260px", maxWidth: "340px",
  } as Partial<CSSStyleDeclaration>);
  const title = doc.createElement("div");
  title.textContent = "Inkommande videosamtal";
  Object.assign(title.style, { fontWeight: "700", color: "#ffffff" } as Partial<CSSStyleDeclaration>);
  const body = doc.createElement("div");
  body.textContent = `Rum: ${roomId}`;
  body.style.color = "#8f98a0";
  const actions = doc.createElement("div");
  Object.assign(actions.style, { display: "flex", gap: "8px" } as Partial<CSSStyleDeclaration>);
  const join = doc.createElement("button");
  join.type = "button"; join.textContent = "Anslut";
  Object.assign(join.style, { backgroundColor: "#5ba32b", color: "#fff", border: "1px solid #7ed957", borderRadius: "3px", padding: "5px 10px", cursor: "pointer", fontSize: "12px" } as Partial<CSSStyleDeclaration>);
  const ignore = doc.createElement("button");
  ignore.type = "button"; ignore.textContent = "Ignorera";
  Object.assign(ignore.style, { backgroundColor: "#3a3f46", color: "#dce6ee", border: "1px solid #555", borderRadius: "3px", padding: "5px 10px", cursor: "pointer", fontSize: "12px" } as Partial<CSSStyleDeclaration>);
  join.onclick = () => { toast.remove(); void handleJoinInviteClick(win, roomId, null); };
  ignore.onclick = () => { toast.remove(); };
  actions.append(join, ignore);
  toast.append(title, body, actions);
  (doc.body || doc.documentElement).appendChild(toast);
  win.setTimeout(() => { if (toast.isConnected) toast.remove(); }, 20000);
}

function parseClockTimeToTodayMs(raw: string, now: Date): number | null {
  const m = raw.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)(?:[:.]([0-5]\d))?\b/);
  if (!m) return null;
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m[1]), Number(m[2]), Number(m[3] || "0"), 0);
  return d.getTime();
}

function parseDateDividerToDayStartMs(text: string, now: Date): number | null {
  const t = text.trim().toLowerCase();
  if (!t) return null;
  if (/\b(idag|today)\b/.test(t)) return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (/\b(igår|yesterday)\b/.test(t)) return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  // ISO-like: 2026-03-01 / 2026/03/01
  const iso = t.match(/\b(20\d{2})[-\/.](\d{1,2})[-\/.](\d{1,2})\b/);
  if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])).getTime();
  // EU-like: 1/3/2026 or 01.03.2026
  const eu = t.match(/\b(\d{1,2})[\/.](\d{1,2})(?:[\/.](20\d{2}))?\b/);
  if (eu) {
    const year = eu[3] ? Number(eu[3]) : now.getFullYear();
    return new Date(year, Number(eu[2]) - 1, Number(eu[1])).getTime();
  }
  // Month name (Swedish/English, minimal)
  const months: Record<string, number> = { jan:0,feb:1,mar:2,apr:3,maj:4,may:4,jun:5,jul:6,aug:7,sep:8,okt:9,oct:9,nov:10,dec:11 };
  const named = t.match(/\b(\d{1,2})\s+([a-zåäö]{3,})\b/i);
  if (named) {
    const key = named[2].slice(0,3).toLowerCase();
    if (key in months) return new Date(now.getFullYear(), months[key], Number(named[1])).getTime();
  }
  return null;
}

function findNearestTimeAndDateDivider(node: HTMLElement): { timeMs: number | null; dayStartMs: number | null } {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let timeMs: number | null = null;
  let dayStartMs: number | null = null;

  // Walk up and scan previous siblings/ancestors for a nearby time label and date divider.
  let cur: HTMLElement | null = node;
  for (let depth = 0; depth < 10 && cur && (timeMs == null || dayStartMs == null); depth++) {
    // inspect current element attributes/text
    if (timeMs == null) {
      for (const attr of ["data-ts", "data-timestamp", "data-time", "timestamp", "datetime", "title"]) {
        const raw = (cur.getAttribute(attr) || "").trim();
        if (!raw) continue;
        if (/^\d{10,13}$/.test(raw)) { const n = Number(raw); timeMs = n < 1_000_000_000_000 ? n * 1000 : n; break; }
        const parsed = Date.parse(raw); if (Number.isFinite(parsed)) { timeMs = parsed; break; }
        const clock = parseClockTimeToTodayMs(raw, now); if (clock != null) { timeMs = clock; break; }
      }
    }
    // look at previous siblings at this level
    let sib = cur.previousElementSibling as HTMLElement | null;
    let sibSteps = 0;
    while (sib && sibSteps < 30 && (timeMs == null || dayStartMs == null)) {
      const text = (sib.textContent || "").trim();
      if (text && text.length <= 80) {
        if (timeMs == null) {
          const tEl = sib.matches("time,[datetime],[data-ts],[data-timestamp],[data-time]") ? sib : (sib.querySelector("time,[datetime],[data-ts],[data-timestamp],[data-time]") as HTMLElement | null);
          if (tEl) {
            for (const attr of ["datetime", "data-ts", "data-timestamp", "data-time", "title"]) {
              const raw = (tEl.getAttribute(attr) || "").trim();
              if (!raw) continue;
              if (/^\d{10,13}$/.test(raw)) { const n = Number(raw); timeMs = n < 1_000_000_000_000 ? n * 1000 : n; break; }
              const parsed = Date.parse(raw); if (Number.isFinite(parsed)) { timeMs = parsed; break; }
            }
          }
          if (timeMs == null) {
            const clock = parseClockTimeToTodayMs(text, now);
            if (clock != null) timeMs = clock;
          }
        }
        if (dayStartMs == null) {
          const day = parseDateDividerToDayStartMs(text, now);
          if (day != null) dayStartMs = day;
        }
      }
      sib = sib.previousElementSibling as HTMLElement | null;
      sibSteps++;
    }

    if (dayStartMs == null) {
      // also inspect this node's own text for date divider markers
      const own = (cur.textContent || "").trim();
      if (own.length <= 60) {
        const day = parseDateDividerToDayStartMs(own, now);
        if (day != null) dayStartMs = day;
      }
    }
    cur = cur.parentElement;
  }

  // If we found a clock time but no explicit date divider, assume today.
  if (timeMs != null && dayStartMs == null) {
    dayStartMs = todayStart;
  }
  // If we found a date divider but no time, use start of that day.
  if (timeMs == null && dayStartMs != null) {
    timeMs = dayStartMs;
  }
  // If date divider is before today, ensure time is on that day.
  if (timeMs != null && dayStartMs != null) {
    const t = new Date(timeMs);
    const onDividerDay = new Date(dayStartMs);
    onDividerDay.setHours(t.getHours(), t.getMinutes(), t.getSeconds(), 0);
    timeMs = onDividerDay.getTime();
  }
  return { timeMs, dayStartMs };
}

function parseMessageTimestampMs(node: HTMLElement): number | null {
  const candidates: Array<{ el: Element; attr: string }[]> = [];
  let cur: HTMLElement | null = node;
  for (let i = 0; i < 8 && cur; i++) {
    for (const attr of ["data-ts", "data-timestamp", "data-time", "timestamp", "datetime", "title"]) {
      if (cur.hasAttribute(attr)) candidates.push([{ el: cur, attr }]);
    }
    const timeEl = cur.querySelector?.("time[datetime], [data-timestamp], [data-ts], [data-time]");
    if (timeEl) {
      for (const attr of ["datetime", "data-timestamp", "data-ts", "data-time", "title"]) {
        if (timeEl.hasAttribute(attr)) candidates.push([{ el: timeEl, attr }]);
      }
    }
    cur = cur.parentElement;
  }
  for (const group of candidates) {
    for (const { el, attr } of group) {
      const raw = (el.getAttribute(attr) || "").trim();
      if (!raw) continue;
      if (/^\d{10,13}$/.test(raw)) {
        const n = Number(raw);
        if (Number.isFinite(n)) return n < 1_000_000_000_000 ? n * 1000 : n;
      }
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
      const clock = parseClockTimeToTodayMs(raw, new Date());
      if (clock != null) return clock;
    }
  }
  const walked = findNearestTimeAndDateDivider(node);
  return walked.timeMs;
}

function detectInviteSenderIsLocal(node: HTMLElement, localName: string): boolean {
  const localNorm = normalizeName(localName);
  if (!localNorm) return false;
  let cur: HTMLElement | null = node;
  for (let i = 0; i < 8 && cur; i++) {
    const cls = (cur.className || "").toString().toLowerCase();
    if (/(^|\s)(iscurrentuser|currentuser|mine|self|local|msgmine)(\s|$)/.test(cls) || cls.includes("currentuser") || cls.includes("iscurrentuser")) {
      // Avoid false positives from unrelated containers; only trust if this looks like a message row.
      if (cls.includes("msg") || cls.includes("chat") || cls.includes("message") || cls.includes("line")) return true;
    }
    const author = cur.querySelector?.("[data-persona-name], [class*='personaName'], [class*='playerName'], [class*='speaker'], [class*='Author']");
    if (author) {
      const name = normalizeName((author as HTMLElement).textContent || (author.getAttribute("data-persona-name") || ""));
      if (name && name === localNorm) {
        // Heuristic: local user's own messages often marked by current-user container; only treat as local when row also lacks friend-only markers.
        const rowCls = cls;
        if (rowCls.includes("current") || rowCls.includes("self") || rowCls.includes("mine")) return true;
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

function makeInviteSignature(ctx: { chatIdentifier: string }, roomId: string, text: string, node: HTMLElement): string {
  const ts = parseMessageTimestampMs(node);
  const tsPart = ts ? String(ts) : "nots";
  // Include a short DOM context hint to avoid collapsing distinct messages with same room at different times but no timestamp.
  const parentText = normalizeName((node.parentElement?.textContent || "").slice(0, 80));
  return `${ctx.chatIdentifier}|${roomId}|${normalizeName(text).slice(0, 120)}|${tsPart}|${parentText.slice(0, 40)}`;
}

function isInviteTooOld(node: HTMLElement, maxAgeMs: number): boolean {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const { timeMs, dayStartMs } = findNearestTimeAndDateDivider(node);
  if (dayStartMs != null && dayStartMs < todayStart) return true; // previous calendar day
  if (timeMs == null) return false;
  return (Date.now() - timeMs) > maxAgeMs;
}

function getInviteAgeInfo(node: HTMLElement): { ageMs: number | null; previousDay: boolean; known: boolean } {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const { timeMs, dayStartMs } = findNearestTimeAndDateDivider(node);
  const previousDay = dayStartMs != null && dayStartMs < todayStart;
  if (previousDay) return { ageMs: Number.POSITIVE_INFINITY, previousDay: true, known: true };
  if (timeMs == null) return { ageMs: null, previousDay: false, known: false };
  return { ageMs: Math.max(0, Date.now() - timeMs), previousDay: false, known: true };
}

function markJoinButtonEnded(btn: HTMLButtonElement): void {
  btn.textContent = "Samtalet avslutat";
  btn.disabled = true;
  btn.style.backgroundColor = "#3a3f46";
  btn.style.color = "#8f98a0";
  btn.style.borderColor = "#555";
  btn.style.cursor = "default";
  btn.onmouseenter = null;
  btn.onmouseleave = null;
  btn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); };
}

export function markHistoricalInvites(doc: Document): void {
  const candidates = Array.from(doc.querySelectorAll("div, span, p")) as HTMLElement[];
  for (const node of candidates) {
    if (node.childElementCount > 0) continue;
    const text = (node.textContent || "").trim();
    if (!text) continue;
    const roomId = extractInviteRoomId(text);
    if (!roomId) continue;
    node.setAttribute("data-steamwebrtc-historical", "1");
  }
}

export function setVideosamtalButtonsEnabled(win: PopupWindow, enabled: boolean): void {
  try {
    const doc = win.document;
    const buttons = Array.from(doc.querySelectorAll(".steam-webrtc-call-btn")) as HTMLButtonElement[];
    for (const btn of buttons) {
      btn.disabled = !enabled;
      btn.style.opacity = enabled ? "1" : "0.65";
      btn.style.pointerEvents = enabled ? "auto" : "none";
      btn.title = enabled ? "Starta videosamtal" : "Videosamtal pågår...";
    }
  } catch { /* ignore */ }
}

function getAllChatPopupWindows(): PopupWindow[] {
  return getAllChatPopups();
}

export function setAllVideosamtalButtonsEnabled(enabled: boolean): void {
  for (const win of getAllChatPopupWindows()) {
    setVideosamtalButtonsEnabled(win, enabled);
  }
}

async function handleJoinInviteClick(win: PopupWindow, roomId: string, btn: HTMLButtonElement | null): Promise<void> {
  const ctx = getWinContext(win);
  // Force-reset stale state if no overlay is visible.
  if (ctx.callState && !win.document.getElementById("steam-webrtc-overlay")) {
    try { hangupCall(ctx.callState); } catch { /* ignore */ }
    ctx.callState = null;
    ctx.overlayCleanup = null;
  }
  if (ctx.isJoining) return;
  ctx.isJoining = true;
  if (btn) { btn.disabled = true; btn.textContent = "Ansluter..."; }
  try {
    await openCallOverlay(win, roomId, { mode: "join" });
    // Join succeeded (overlay opened). Restore button so it can be used again after leaving.
    if (btn && !btn.textContent?.includes("avslutat")) {
      btn.disabled = false;
      btn.textContent = "Anslut till videosamtal";
      btn.style.backgroundColor = "#2a475e";
      btn.style.color = "#c7d5e0";
      btn.style.borderColor = "#3d6c8f";
      btn.style.cursor = "pointer";
    }
  } catch (err) {
    console.warn("[SteamWebRTC] Kunde inte ansluta till samtal:", err);
    if (btn) markJoinButtonEnded(btn);
  } finally {
    ctx.isJoining = false;
  }
}

export function scanIncomingInvites(doc: Document, popupName: string): void {
  const win = (doc.defaultView as PopupWindow) || (window as unknown as PopupWindow);
  const ctx = getWinContext(win);
  ctx.chatIdentifier = getChatIdentifier(doc, popupName);
  const localName = ctx.localDisplayNameCache || getLocalSteamDisplayName(win);
  ctx.localDisplayNameCache = localName;

  const candidates = Array.from(doc.querySelectorAll("div, span, p")) as HTMLElement[];
  for (const node of candidates) {
    if (node.getAttribute("data-steamwebrtc-processed") === "1") continue;
    if (node.childElementCount > 0) continue;
    const text = (node.textContent || "").trim();
    if (!text) continue;
    const roomId = extractInviteRoomId(text);
    if (!roomId) continue;

    node.setAttribute("data-steamwebrtc-processed", "1");
    const parent = node.parentElement as HTMLElement | null;
    if (!parent) continue;
    if (parent.querySelector(`.steam-webrtc-join-btn[data-room-id="${CSS.escape(roomId)}"]`)) continue;
    if (parent.querySelector(".steam-webrtc-join-btn")) continue;

    const sig = makeInviteSignature(ctx, roomId, text, node);
    const alreadySeen = ctx.processedInviteSigs.has(sig);
    ctx.processedInviteSigs.add(sig);

    const age = getInviteAgeInfo(node);
    const tooOldToJoin = age.previousDay || (age.ageMs != null && age.ageMs > 15 * 60 * 1000);
    const tooOldForAlert = age.ageMs != null && age.ageMs > 2 * 60 * 1000;
    const sentByLocal = detectInviteSenderIsLocal(node, localName) || Array.from(sentInvites).some((k) => k.endsWith(`:${roomId}`));
    const historical = node.getAttribute("data-steamwebrtc-historical") === "1" || Date.now() < ctx.suppressInviteAlertsUntil;

    const joinBtn = doc.createElement("button");
    joinBtn.type = "button";
    joinBtn.className = "steam-webrtc-join-btn";
    joinBtn.setAttribute("data-steamwebrtc-processed", "1");
    joinBtn.setAttribute("data-room-id", roomId);
    Object.assign(joinBtn.style, {
      display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: "0", marginLeft: "8px", padding: "4px 10px",
      backgroundColor: "#2a475e", color: "#c7d5e0", border: "1px solid #3d6c8f", borderRadius: "3px", cursor: "pointer",
      fontSize: "12px", fontWeight: "600", whiteSpace: "nowrap", fontFamily: '"Motiva Sans", Arial, sans-serif', verticalAlign: "middle",
    } as Partial<CSSStyleDeclaration>);

    if (tooOldToJoin) {
      markJoinButtonEnded(joinBtn);
      parent.appendChild(joinBtn);
      continue;
    }

    joinBtn.textContent = "Anslut till videosamtal";
    joinBtn.onmouseenter = () => { if (joinBtn.disabled) return; joinBtn.style.backgroundColor = "#66c0f4"; joinBtn.style.color = "#1b2838"; };
    joinBtn.onmouseleave = () => { if (joinBtn.disabled) return; joinBtn.style.backgroundColor = "#2a475e"; joinBtn.style.color = "#c7d5e0"; };
    joinBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      // For recent/unknown-age invites, probe by attempting join (2.5s timeout handled in joinRoom).
      void handleJoinInviteClick(win, roomId, joinBtn);
    };

    parent.appendChild(joinBtn);

    const shouldAlert = !alreadySeen && !historical && !sentByLocal && !tooOldForAlert && age.known;
    if (shouldAlert) {
      // Deduplicate toasts by room for this popup while visible.
      const toastKey = `toast:${roomId}`;
      if (!ctx.processedInviteSigs.has(toastKey)) {
        ctx.processedInviteSigs.add(toastKey);
        playCallChime(win, "invite");
        showIncomingInviteToast(win, roomId);
      }
    }
  }
}

function getAllChatPopups(): PopupWindow[] {
  const g = window as unknown as {
    g_PopupManager?: unknown;
    g_PopupManagerManager?: unknown;
  };
  const managers = [g.g_PopupManager, g.g_PopupManagerManager].filter(Boolean);
  const out: PopupWindow[] = [];
  const seen = new Set<unknown>();

  const collectFromManager = (pm: unknown) => {
    const m = pm as Record<string, unknown> | null;
    if (!m) return;
    const push = (v: unknown) => {
      if (!v || seen.has(v)) return;
      seen.add(v);
      const p = v as Record<string, unknown>;
      const win = (p?.m_popup || p?.window || p?.m_Window || p) as PopupWindow | null;
      if (win && typeof win === "object" && (win as PopupWindow).document) out.push(win as PopupWindow);
    };
    try {
      const getExisting = m.GetExistingPopups;
      if (typeof getExisting === "function") {
        const arr = (getExisting as () => unknown[]).call(m);
        if (Array.isArray(arr)) arr.forEach(push);
      }
    } catch { /* ignore */ }
    for (const candidate of [m.m_mapPopups, m.m_rgPopups, m.m_mapManagers]) {
      if (!candidate) continue;
      try {
        if (candidate instanceof Map) candidate.forEach((v) => push(v));
        else if (typeof candidate === "object") Object.values(candidate as Record<string, unknown>).forEach(push);
      } catch { /* ignore */ }
    }
  };

  for (const pm of managers) collectFromManager(pm);
  return out;
}

function normalizeName(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function findFriendChatTextarea(targetDisplayName: string): { win: PopupWindow; textarea: HTMLTextAreaElement } | null {
  const target = normalizeName(targetDisplayName);
  if (!target) return null;
  const popups = getAllChatPopups();

  // Pass 1: visible chat popup whose title/header contains the name.
  for (const win of popups) {
    try {
      const doc = win.document;
      const textareas = Array.from(doc.querySelectorAll("textarea")) as HTMLTextAreaElement[];
      const visible = textareas.filter(isVisible);
      if (visible.length === 0) continue;
      const haystack = normalizeName(
        [
          doc.title || "",
          (doc.querySelector("[data-persona-name]") as HTMLElement | null)?.textContent || "",
          (doc.querySelector(".personanameandstatus_playerName") as HTMLElement | null)?.textContent || "",
          (doc.querySelector(".FriendChatTypingNotification") as HTMLElement | null)?.textContent || "",
        ].join(" ")
      );
      if (haystack.includes(target)) {
        return { win, textarea: visible[0] };
      }
    } catch { /* ignore */ }
  }

  // Pass 2: any popup with a textarea where name appears in DOM text.
  for (const win of popups) {
    try {
      const doc = win.document;
      const textareas = Array.from(doc.querySelectorAll("textarea")) as HTMLTextAreaElement[];
      const visible = textareas.filter(isVisible);
      if (visible.length === 0) continue;
      const bodyText = normalizeName((doc.body?.innerText || "").slice(0, 2000));
      if (bodyText.includes(target)) {
        return { win, textarea: visible[0] };
      }
    } catch { /* ignore */ }
  }

  return null;
}

function clickFriendInFriendsList(targetDisplayName: string): boolean {
  const target = normalizeName(targetDisplayName);
  const popups = getAllChatPopups();
  for (const win of popups) {
    try {
      const doc = win.document;
      const nodes = Array.from(doc.querySelectorAll("span, div, a, button")) as HTMLElement[];
      for (const node of nodes) {
        if (node.childElementCount > 2) continue;
        const text = normalizeName(node.textContent || "");
        if (!text || text !== target) continue;
        // Click the friend entry (prefer a clickable ancestor).
        const clickable = (node.closest("[role='button'], button, a, [class*='friend'], [class*='Friend']") as HTMLElement | null) || node;
        clickable.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, view: win }));
        return true;
      }
    } catch { /* ignore */ }
  }
  return false;
}

export async function sendInviteToFriend(targetDisplayName: string, roomId: string): Promise<boolean> {
  const inviteText = buildInviteMessage(roomId, window);
  return await sendDirectSteamMessage(targetDisplayName, inviteText);
}

async function trySendViaSteamClient(targetDisplayName: string, messageText: string): Promise<boolean> {
  try {
    const w = window as unknown as {
      SteamClient?: {
        Friends?: {
          SendMessage?: (steamId: string, message: string) => Promise<unknown> | unknown;
        };
      };
      g_FriendsUIApp?: { FriendStore?: { GetFriend?: (id: unknown) => unknown; m_mapFriends?: Map<unknown, unknown> } };
    };
    const send = w.SteamClient?.Friends?.SendMessage;
    if (typeof send !== "function") return false;
    // Best-effort: resolve persona name -> steamid from friend store structures if present.
    const target = normalizeName(targetDisplayName);
    const friendStore = w.g_FriendsUIApp?.FriendStore as Record<string, unknown> | undefined;
    const maps = [friendStore?.m_mapFriends, friendStore?.m_Friends];
    for (const m of maps) {
      if (!(m instanceof Map)) continue;
      for (const [id, v] of m.entries()) {
        const rec = v as Record<string, unknown> | null;
        const name = normalizeName(String(rec?.persona_name ?? rec?.m_strPlayerName ?? rec?.display_name ?? ""));
        const sid = typeof id === "string" ? id : (typeof rec?.accountid === "string" ? rec.accountid : null);
        if (name && sid && name === target) {
          await Promise.resolve(send(sid, messageText));
          return true;
        }
      }
    }
  } catch { /* ignore */ }
  return false;
}

export async function sendDirectSteamMessage(targetDisplayName: string, messageText: string): Promise<boolean> {
  const text = messageText.trim();
  if (!text) return false;
  if (await trySendViaSteamClient(targetDisplayName, text)) return true;

  let found = findFriendChatTextarea(targetDisplayName);
  if (!found) {
    // Try to open from friends list, then retry shortly.
    clickFriendInFriendsList(targetDisplayName);
    await new Promise((r) => setTimeout(r, 500));
    found = findFriendChatTextarea(targetDisplayName);
  }
  if (!found) {
    console.warn("[SteamWebRTC] Kunde inte hitta chatt för:", targetDisplayName);
    return false;
  }

  const { win, textarea } = found;
  const targetWin = win as unknown as Window & typeof globalThis;
  dispatchNativeInput(targetWin, textarea, text);
  textarea.focus();
  targetWin.setTimeout(() => {
    try {
      sendTextarea(targetWin, textarea);
    } catch (err) {
      console.warn("[SteamWebRTC] Kunde inte skicka direktmeddelande:", err);
    }
  }, 60);
  return true;
}

function safeText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!s || s.length > 48) return null;
  if (/^(steam|steam chat|friends list|vänner|okänd)$/i.test(s)) return null;
  return s;
}

function getMainWindowDoc(): Document | null {
  const candidates: Array<Window | null | undefined> = [
    window.opener,
    window.top,
    window,
  ];
  for (const w of candidates) {
    try {
      const doc = w?.document;
      if (!doc) continue;
      if (doc.querySelector('[class*="accountName"], [class*="persona"] , [class*="currentUser"]')) return doc;
    } catch { /* ignore */ }
  }
  return window.document || null;
}

function readSteamClientPersona(): string | null {
  const w = window as unknown as {
    SteamClient?: {
      User?: { GetLoginUsers?: () => Promise<unknown>; GetCurrentUser?: () => Promise<unknown> };
      Friends?: { GetPersonaName?: () => Promise<unknown> | string };
    };
    g_FriendsUIApp?: { m_CurrentUser?: { persona_name?: string; m_strPlayerName?: string } };
    App?: { m_CurrentUser?: { persona_name?: string; m_strPlayerName?: string; m_strPersonaName?: string } };
    g_steamID?: string;
    LoginStore?: { m_strAccountName?: string; m_strPersonaName?: string };
  };
  try {
    const candidates = [
      w.LoginStore?.m_strPersonaName,
      w.LoginStore?.m_strAccountName,
      w.g_FriendsUIApp?.m_CurrentUser?.persona_name,
      w.g_FriendsUIApp?.m_CurrentUser?.m_strPlayerName,
      w.App?.m_CurrentUser?.persona_name,
      w.App?.m_CurrentUser?.m_strPlayerName,
      w.App?.m_CurrentUser?.m_strPersonaName,
    ];
    for (const c of candidates) {
      const s = safeText(c);
      if (s) return s;
    }
  } catch { /* ignore */ }
  return null;
}

function readLocalNameFromMainWindowDom(): string | null {
  const doc = getMainWindowDoc();
  if (!doc) return null;
  const selectors = [
    '[class*="currentUser"] [class*="personaName"]',
    '[class*="currentUser"] [class*="accountName"]',
    '[class*="AccountMenu"] [class*="persona"]',
    '[class*="accountName"]',
    '[class*="personanameandstatus_playerName"]',
  ];
  for (const sel of selectors) {
    const nodes = Array.from(doc.querySelectorAll(sel)) as HTMLElement[];
    for (const node of nodes) {
      // Avoid chat header / conversation title by preferring elements in account/current-user areas.
      const inAccountArea = !!node.closest('[class*="currentUser"], [class*="Account"], [class*="account"], [class*="userMenu"], [class*="AvatarAndUser"]');
      if (!inAccountArea && /personanameandstatus_playerName/i.test(sel)) continue;
      const text = safeText(node.textContent);
      if (text) return text;
    }
  }
  return null;
}

export function getLocalSteamDisplayName(_fallbackWin: PopupWindow): string {
  const ctx = getWinContext(_fallbackWin);
  if (ctx.localDisplayNameCache) return ctx.localDisplayNameCache;

  const native = readSteamClientPersona();
  if (native) { ctx.localDisplayNameCache = native; return native; }

  const domName = readLocalNameFromMainWindowDom();
  if (domName) { ctx.localDisplayNameCache = domName; return domName; }

  // Last resort: visible account-like text nodes from top-level document only (never chat doc title/tab name).
  try {
    const doc = getMainWindowDoc();
    if (doc) {
      const meta = safeText((doc.querySelector('meta[name="user"]') as HTMLMetaElement | null)?.content);
      if (meta) { ctx.localDisplayNameCache = meta; return meta; }
    }
  } catch { /* ignore */ }

  const fallback = "Du";
  ctx.localDisplayNameCache = fallback;
  return fallback;
}
