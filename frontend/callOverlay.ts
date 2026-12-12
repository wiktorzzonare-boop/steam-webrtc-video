import type { CallState, OverlayHandle, PopupWindow } from "./types";
import { getWinContext } from "./state";
import {
  CAMERA_QUALITY_PRESETS,
  QUALITY_MAX_HEIGHTS,
  SCREEN_QUALITY_PRESETS,
  buildWebInviteUrl,
  clampOverlayGeometry,
  computeGridLayout as computeGridLayoutPure,
  computePopupMove,
  computePopupResize,
  createNoticeAutoClear,
  isStaleCallState,
  qualityLabel,
  type NoticeAutoClear,
  type OverlayGeometry,
  type QualityMaxHeight,
  type QualityPreset,
  type ResizeMode,
} from "./roomLogic";
import {
  enumerateMediaDevices,
  getPrimaryPeerConnectionForParticipant,
  hangupCall,
  joinRoom,
  publishLocalMediaState,
  replaceAudioTrackByDevice,
  replaceVideoTrackByDevice,
  sendChatMessage,
  sendQualityRequestToPeer,
  setOutgoingCameraQuality,
  setOutgoingScreenQuality,
  setVoiceIsolationEnabled,
  startScreenShare,
  stopScreenShare,
} from "./webrtcRoom";
import { authorLabel, formatChatTime } from "./chatMessage";
import { getLocalSteamDisplayName, getWebClientBaseUrl, getAllChatPopups, playCallChime, sendDirectSteamMessage, sendInviteToFriend, setAllVideosamtalButtonsEnabled, setWebClientBaseUrl } from "./chatBridge";

type TileKind = "camera" | "screen";
type TileId = string;

interface TileRecord {
  id: TileId;
  peerId: string;
  kind: TileKind;
  tile: HTMLDivElement;
  video: HTMLVideoElement;
  nameBadge: HTMLDivElement;
  signalBadge: HTMLDivElement;
  mutedBadge: HTMLDivElement;
  /** Muted-mic SVG badge: shown when this participant's mic is muted. */
  micBadge: HTMLDivElement;
  /** True while the tile shows the camera-off avatar placeholder. */
  cameraOff: boolean;
  placeholder: HTMLDivElement;
  menu: HTMLDivElement;
  volumeWrap: HTMLDivElement | null;
  displayName: string;
  isGuest: boolean;
}

interface AudioMeter {
  ctx: AudioContext;
  analyser: AnalyserNode;
  source: MediaStreamAudioSourceNode;
  data: Uint8Array<ArrayBuffer>;
}

interface OverlayRuntime {
  handle: OverlayHandle;
  win: PopupWindow;
  roomId: string;
  tiles: Map<TileId, TileRecord>;
  spotlightId: TileId | null;
  fullscreen: boolean;
  minimized: boolean;
  /** Default video fit for all tiles: "contain" letterboxes, "cover" crops to fill. */
  videoFit: "contain" | "cover";
  statsTimer: number | null;
  callTimer: number | null;
  callStartedAt: number;
  menuCloser: ((e: MouseEvent) => void) | null;
  miniChat: { wrap: HTMLDivElement; title: HTMLDivElement; input: HTMLInputElement; target: string } | null;
  roomChat: {
    wrap: HTMLDivElement;
    list: HTMLDivElement;
    input: HTMLInputElement;
    send: HTMLButtonElement;
    button: HTMLButtonElement;
    badge: HTMLSpanElement;
    unread: number;
  } | null;
  openRoomChat: (() => void) | null;
  getState: (() => CallState | null) | null;
  localDisplayName: string;
  selectedSpeakerId: string;
  audioMeters: Map<string, AudioMeter>;
  activeSpeakerPeerId: string | null;
  idleTimer: number | null;
  controlsVisible: boolean;
  keyHandler: ((e: KeyboardEvent) => void) | null;
  fsHandler: (() => void) | null;
  webkitFsHandler: (() => void) | null;
  invitePopover: HTMLDivElement | null;
  invitedFriends: Set<string>;
  gridObserver: ResizeObserver | null;
  resizeHandler: (() => void) | null;
  deviceChangeHandler: (() => void) | null;
  /** Auto-clears transient notice-box messages (device switched, quality requests etc.) after 4s. */
  statusFlash: NoticeAutoClear | null;
  /** Auto-clears transient invite-popover status messages after 4s. */
  invitePopoverFlash: NoticeAutoClear | null;
  /** Floating settings popover (device/quality selects) + its outside-click/Escape closers. */
  settingsPopover: HTMLDivElement | null;
  settingsCloser: ((e: MouseEvent) => void) | null;
  settingsEscHandler: ((e: KeyboardEvent) => void) | null;
}

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K): HTMLElementTagNameMap[K] {
  return doc.createElement(tag);
}

function setStyles(node: HTMLElement, styles: Partial<CSSStyleDeclaration>): void {
  Object.assign(node.style, styles);
}

function makeButton(doc: Document, label: string, bg: string): HTMLButtonElement {
  const btn = el(doc, "button");
  btn.type = "button";
  btn.textContent = label;
  setStyles(btn, {
    backgroundColor: bg, color: "#ffffff", border: "1px solid rgba(255,255,255,0.12)", borderRadius: "3px",
    padding: "6px 10px", cursor: "pointer", fontSize: "12px", lineHeight: "1.2",
    fontFamily: '"Motiva Sans", Arial, sans-serif', whiteSpace: "nowrap",
  });
  return btn;
}

function makeSelect(doc: Document, label: string): { wrap: HTMLDivElement; select: HTMLSelectElement } {
  const wrap = el(doc, "div");
  setStyles(wrap, { display: "flex", flexDirection: "column", gap: "2px", minWidth: "72px", flex: "1 1 84px" });
  const lab = el(doc, "label");
  lab.textContent = label;
  setStyles(lab, { fontSize: "10px", color: "#8f98a0" });
  const select = el(doc, "select");
  setStyles(select, {
    width: "100%", minWidth: "0", backgroundColor: "#1b2838", color: "#c7d5e0",
    border: "1px solid #3d6c8f", borderRadius: "3px", padding: "4px 6px", fontSize: "11px",
    fontFamily: '"Motiva Sans", Arial, sans-serif',
  });
  wrap.appendChild(lab); wrap.appendChild(select);
  return { wrap, select };
}

function svgEl<K extends keyof SVGElementTagNameMap>(doc: Document, tag: K): SVGElementTagNameMap[K] {
  return doc.createElementNS("http://www.w3.org/2000/svg", tag);
}

// ---------------------------------------------------------------------------
// Icon system: compact SVG icons for toolbar/header buttons (no innerHTML).
// ---------------------------------------------------------------------------

type IconName =
  | "mic" | "micOff" | "video" | "videoOff" | "screen"
  | "voice" | "fitContain" | "fitFill" | "chat" | "user" | "userPlus"
  | "popout" | "dock" | "minimize" | "expand" | "fullscreen" | "exitFullscreen" | "hangup" | "gear";

/** Stroke-based 24x24 icon paths (rendered with stroke=currentColor). */
const ICON_PATHS: Record<IconName, string[]> = {
  mic: ["M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z", "M5 10v1a7 7 0 0 0 14 0v-1", "M12 18v4", "M8 22h8"],
  micOff: ["M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z", "M5 10v1a7 7 0 0 0 14 0v-1", "M12 18v4", "M8 22h8", "M3 3l18 18"],
  video: ["M2 6a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z", "M15 10l6-4v12l-6-4"],
  videoOff: ["M2 6a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z", "M15 10l6-4v12l-6-4", "M3 3l18 18"],
  screen: ["M3 4h18v12H3z", "M8 20h8", "M12 16v4"],
  voice: ["M22 12h-4l-3 9L9 3l-3 9H2"],
  fitContain: ["M4 4h16v16H4z", "M9 9h6v6H9z"],
  fitFill: ["M8 3H5a2 2 0 0 0-2 2v3", "M21 8V5a2 2 0 0 0-2-2h-3", "M3 16v3a2 2 0 0 0 2 2h3", "M16 21h3a2 2 0 0 0 2-2v-3"],
  chat: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"],
  user: ["M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M5 21v-1a7 7 0 0 1 14 0v1"],
  userPlus: ["M15 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2", "M8.5 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M19 8v6", "M22 11h-6"],
  popout: ["M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6", "M15 3h6v6", "M10 14L21 3"],
  dock: ["M12 3v11", "M8 10l4 4 4-4", "M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"],
  minimize: ["M6 9l6 6 6-6"],
  expand: ["M18 15l-6-6-6 6"],
  fullscreen: ["M8 3H5a2 2 0 0 0-2 2v3", "M21 8V5a2 2 0 0 0-2-2h-3", "M3 16v3a2 2 0 0 0 2 2h3", "M16 21h3a2 2 0 0 0 2-2v-3"],
  exitFullscreen: ["M8 3v3a2 2 0 0 1-2 2H3", "M21 8h-3a2 2 0 0 1-2-2V3", "M3 16h3a2 2 0 0 1 2 2v3", "M16 21v-3a2 2 0 0 1 2-2h3"],
  hangup: ["M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z", "M3 3l18 18"],
  gear: ["M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0", "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"],
};

function makeIconSvg(doc: Document, name: IconName, size: number): SVGSVGElement {
  const svg = svgEl(doc, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.style.display = "block";
  svg.style.pointerEvents = "none";
  for (const d of ICON_PATHS[name]) {
    const p = svgEl(doc, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

/** Replaces a button's content with an SVG icon and sets its Swedish tooltip. */
function setIconButton(btn: HTMLButtonElement, name: IconName, title: string, size = 16): void {
  btn.replaceChildren(makeIconSvg(btn.ownerDocument, name, size));
  btn.title = title;
  btn.setAttribute("aria-label", title);
}

/** Compact square styling for icon-only buttons (fits 360px-wide overlays). */
function styleIconButton(btn: HTMLButtonElement): void {
  setStyles(btn, { display: "inline-flex", alignItems: "center", justifyContent: "center", padding: "6px 8px" });
}

function makeSignalIcon(doc: Document, bars: number, color: string, title: string): SVGSVGElement {
  const svg = svgEl(doc, "svg");
  svg.setAttribute("viewBox", "0 0 20 14"); svg.setAttribute("width", "20"); svg.setAttribute("height", "14");
  svg.setAttribute("aria-label", title); (svg as unknown as HTMLElement).title = title;
  const heights = [3, 6, 9, 12];
  for (let i = 0; i < 4; i++) {
    const rect = svgEl(doc, "rect");
    rect.setAttribute("x", String(1 + i * 5)); rect.setAttribute("y", String(13 - heights[i]));
    rect.setAttribute("width", "3"); rect.setAttribute("height", String(heights[i]));
    rect.setAttribute("rx", "0.8"); rect.setAttribute("fill", i < bars ? color : "rgba(255,255,255,0.2)");
    svg.appendChild(rect);
  }
  return svg;
}

function setSignalBadge(doc: Document, badge: HTMLDivElement, bars: number, color: string, title: string): void {
  badge.replaceChildren(); badge.appendChild(makeSignalIcon(doc, bars, color, title)); badge.title = title;
}

function tileId(peerId: string, kind: TileKind): TileId { return `${peerId}:${kind}`; }

function createTile(doc: Document, id: TileId, peerId: string, kind: TileKind, name: string, isGuest = false): TileRecord {
  const tile = el(doc, "div"); tile.setAttribute("data-tile-id", id);
  setStyles(tile, { position: "relative", backgroundColor: "#0e141b", borderRadius: "4px", overflow: "hidden", minHeight: "140px", aspectRatio: "16 / 9", border: "1px solid #2a475e", cursor: "pointer", transition: "box-shadow 120ms ease, border-color 120ms ease" });
  const video = el(doc, "video");
  video.autoplay = true; video.playsInline = true; video.muted = peerId === "local"; video.defaultMuted = peerId === "local";
  const isLocalCam = peerId === "local" && kind === "camera";
  setStyles(video, { width: "100%", height: "100%", objectFit: "contain", display: "block", backgroundColor: "#0b0f14", transform: isLocalCam ? "scaleX(-1)" : "none" });
  const placeholder = el(doc, "div");
  setStyles(placeholder, { position: "absolute", inset: "0", display: "flex", alignItems: "center", justifyContent: "center", color: "#8f98a0", fontSize: "12px", fontFamily: '"Motiva Sans", Arial, sans-serif', pointerEvents: "none", padding: "8px", textAlign: "center" });
  placeholder.textContent = peerId === "local" ? (kind === "screen" ? "Din skärm" : "Ingen kamerabild") : "Väntar på video...";
  const nameBadge = el(doc, "div"); nameBadge.textContent = name;
  setStyles(nameBadge, { position: "absolute", left: "8px", bottom: "8px", fontSize: "11px", color: "#dce6ee", backgroundColor: "rgba(15,20,28,0.72)", padding: "3px 7px", borderRadius: "4px", maxWidth: "calc(100% - 72px)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", pointerEvents: "none", border: "1px solid rgba(255,255,255,0.08)" });
  const signalBadge = el(doc, "div");
  setStyles(signalBadge, { position: "absolute", right: "8px", bottom: "8px", display: "inline-flex", alignItems: "center", justifyContent: "center", backgroundColor: "rgba(15,20,28,0.72)", padding: "3px 6px", borderRadius: "4px", border: "1px solid rgba(255,255,255,0.08)", minWidth: "28px", minHeight: "20px" });
  setSignalBadge(doc, signalBadge, 4, "#7ed957", "Lokal");
  const mutedBadge = el(doc, "div"); mutedBadge.textContent = "Tystad lokalt";
  setStyles(mutedBadge, { position: "absolute", right: "8px", top: "8px", fontSize: "10px", color: "#ffcf99", backgroundColor: "rgba(15,20,28,0.82)", padding: "2px 6px", borderRadius: "4px", display: "none", border: "1px solid rgba(255,255,255,0.08)" });
  // Muted-mic badge: shown when this participant's microphone is muted (their
  // own media-state report for remote tiles, local track state for the local tile).
  const micBadge = el(doc, "div");
  micBadge.title = "Mikrofon av";
  micBadge.setAttribute("aria-label", "Mikrofon av");
  micBadge.appendChild(makeIconSvg(doc, "micOff", 14));
  setStyles(micBadge, { position: "absolute", left: "8px", top: "8px", display: "none", alignItems: "center", justifyContent: "center", color: "#ffcf99", backgroundColor: "rgba(15,20,28,0.82)", padding: "3px 5px", borderRadius: "4px", border: "1px solid rgba(255,255,255,0.08)", pointerEvents: "none" });
  const menu = el(doc, "div");
  setStyles(menu, { position: "absolute", left: "8px", top: "8px", display: "none", flexDirection: "column", gap: "4px", backgroundColor: "rgba(20,28,38,0.96)", border: "1px solid #3d6c8f", borderRadius: "4px", padding: "6px", zIndex: "20", minWidth: "170px", boxShadow: "0 6px 18px rgba(0,0,0,0.5)" });
  tile.append(video, placeholder, nameBadge, signalBadge, mutedBadge, micBadge, menu);
  return { id, peerId, kind, tile, video, nameBadge, signalBadge, mutedBadge, micBadge, cameraOff: false, placeholder, menu, volumeWrap: null, displayName: name, isGuest };
}

/**
 * Camera-off placeholder: centered profile avatar, display name and "Kamera av".
 * Shown on local and remote camera tiles whose video track is disabled, replacing
 * the empty black box. Built with DOM APIs only (no innerHTML).
 */
function setCameraOffPlaceholder(doc: Document, rec: TileRecord): void {
  rec.placeholder.replaceChildren();
  setStyles(rec.placeholder, { flexDirection: "column", gap: "6px", backgroundColor: "#0e141b" });
  const avatar = makeIconSvg(doc, "user", 44);
  avatar.style.color = "#5c6773";
  const name = el(doc, "div");
  name.textContent = rec.displayName;
  setStyles(name, { fontSize: "12px", color: "#c7d5e0", maxWidth: "90%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });
  const label = el(doc, "div");
  label.textContent = "Kamera av";
  setStyles(label, { fontSize: "10px", color: "#8f98a0" });
  rec.placeholder.append(avatar, name, label);
  rec.placeholder.style.display = "flex";
  rec.cameraOff = true;
}

/** Restores a camera tile's placeholder to plain waiting text after camera-off. */
function clearCameraOffPlaceholder(rec: TileRecord, waitingText: string): void {
  rec.placeholder.textContent = waitingText;
  setStyles(rec.placeholder, { flexDirection: "", backgroundColor: "transparent" });
  rec.cameraOff = false;
  // Hide the placeholder entirely when a live, enabled video stream is attached.
  const stream = rec.video.srcObject as MediaStream | null;
  const hasLiveVideo = !!stream && stream.getVideoTracks().some((t) => t.readyState === "live" && !t.muted);
  rec.placeholder.style.display = hasLiveVideo ? "none" : "flex";
}

/** Keeps a camera tile's camera-off placeholder in sync with the participant state. */
function syncCameraOffPlaceholder(rt: OverlayRuntime, rec: TileRecord, cameraOff: boolean): void {
  if (rec.kind !== "camera") return;
  if (cameraOff && !rec.cameraOff) setCameraOffPlaceholder(rt.win.document, rec);
  else if (!cameraOff && rec.cameraOff) clearCameraOffPlaceholder(rec, rec.peerId === "local" ? "Ingen kamerabild" : "Väntar på video...");
}

async function applySinkId(video: HTMLVideoElement, sinkId: string): Promise<void> {
  const anyVideo = video as HTMLVideoElement & { setSinkId?: (id: string) => Promise<void> };
  if (typeof anyVideo.setSinkId !== "function" || !sinkId || sinkId === "default") return;
  try { await anyVideo.setSinkId(sinkId); } catch (err) { console.warn("[SteamWebRTC] setSinkId misslyckades:", err); }
}

function attachStreamToVideo(win: PopupWindow, rec: TileRecord, stream: MediaStream, isLocal: boolean, sinkId: string): void {
  const video = rec.video;
  if (isLocal) {
    video.muted = true; video.defaultMuted = true; video.volume = 1;
  } else {
    video.defaultMuted = false;
    // preserve explicit local-mute state, but default to audible for remote streams
    video.muted = rec.mutedBadge.style.display === "block" ? true : false;
    video.volume = Number.isFinite(video.volume) && video.volume > 0 ? video.volume : 1;
  }
  video.autoplay = true; video.playsInline = true;
  if (video.srcObject !== stream) video.srcObject = stream;

  const tryPlay = () => {
    void video.play().catch(() => {
      // Autoplay blocked (common for remote audio). Unlock on first user gesture.
      const unlock = () => {
        try {
          const Ctx = (win as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
            || (win as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (Ctx) {
            const anyWin = win as unknown as { __swAudioCtx?: AudioContext };
            if (!anyWin.__swAudioCtx || anyWin.__swAudioCtx.state === "closed") anyWin.__swAudioCtx = new Ctx();
            void anyWin.__swAudioCtx.resume().catch((): void => undefined);
          }
        } catch { /* ignore */ }
        try {
          const root = video.closest("[data-sw-root]") as HTMLElement | null;
          const videos = Array.from((root || win.document).querySelectorAll("video")) as HTMLVideoElement[];
          for (const v of videos) { try { void v.play().catch((): void => undefined); } catch { /* ignore */ } }
        } catch { /* ignore */ }
        try { win.document.removeEventListener("pointerdown", unlock, true); } catch { /* ignore */ }
        try { win.document.removeEventListener("keydown", unlock, true); } catch { /* ignore */ }
      };
      try { win.document.addEventListener("pointerdown", unlock, true); } catch { /* ignore */ }
      try { win.document.addEventListener("keydown", unlock, true); } catch { /* ignore */ }
    });
  };
  tryPlay();
  if (!isLocal) void applySinkId(video, sinkId);
  // While a camera-off placeholder is shown it must stay visible even though the
  // stream technically carries (disabled/black) video tracks.
  const keepPlaceholder = () => rec.cameraOff;
  video.onloadedmetadata = () => { tryPlay(); if (!keepPlaceholder() && (stream.getVideoTracks().length > 0 || stream.getAudioTracks().length > 0)) rec.placeholder.style.display = "none"; };
  if (!keepPlaceholder() && video.readyState >= 1 && (stream.getVideoTracks().length > 0 || stream.getAudioTracks().length > 0)) rec.placeholder.style.display = "none";
  for (const t of stream.getTracks()) {
    t.onunmute = () => { if (!keepPlaceholder()) rec.placeholder.style.display = "none"; tryPlay(); };
    t.onmute = () => { if (!keepPlaceholder() && stream.getVideoTracks().every(v => !v.enabled || v.muted) && stream.getAudioTracks().length === 0) rec.placeholder.style.display = "flex"; };
    t.onended = () => { if (!keepPlaceholder() && stream.getTracks().every(x => x.readyState === "ended")) rec.placeholder.style.display = "flex"; };
  }
  if (isLocal && rec.kind === "camera" && stream.getVideoTracks().length > 0) {
    win.setTimeout(async () => {
      if (video.videoWidth === 0 && stream.getVideoTracks().some((t) => t.readyState === "live")) {
        const autoWin = win as PopupWindow & { __swCamAutoSwitched?: boolean };
        const root = video.closest("[data-sw-root]") as HTMLElement | null;
        const notice = root?.querySelector("[data-sw-notice]") as HTMLDivElement | null;
        const noticeText = notice?.querySelector("[data-sw-notice-text]") as HTMLDivElement | null;
        const camSelect = root?.querySelector('select[data-sw-select="camera"]') as HTMLSelectElement | null;
        if (camSelect && camSelect.options.length > 1 && !autoWin.__swCamAutoSwitched) {
          const options = Array.from(camSelect.options).map((o) => o.value).filter(Boolean);
          const cur = camSelect.value;
          const idx = options.indexOf(cur);
          const next = options.length > 0 ? options[(idx + 1) % options.length] : "";
          if (next && next !== cur) {
            autoWin.__swCamAutoSwitched = true;
            if (notice) { notice.style.display = "flex"; if (noticeText) noticeText.textContent = "Kameran gav ingen bild. Byter automatiskt..."; }
            camSelect.value = next;
            camSelect.dispatchEvent(new Event("change"));
            return;
          }
        }
        if (notice) { notice.style.display = "flex"; if (noticeText) noticeText.textContent = "Kameran levererar ingen bild. Prova att byta kamera i inställningarna."; }
      }
    }, 1500);
  }
}

function computeGridLayout(count: number, width: number, height: number): { columns: number; rows: number } {
  const layout = computeGridLayoutPure(count, width, height);
  return { columns: layout.columns, rows: layout.rows };
}

function layoutTiles(rt: OverlayRuntime): void {
  const all = Array.from(rt.tiles.values());
  const grid = rt.handle.videoGrid;
  for (const t of all) {
    t.tile.style.display = "block";
    // Fit mode is global (Anpassa/Fyll toggle); keep every tile in sync.
    t.video.style.objectFit = rt.videoFit;
    const cam = t.peerId === "local" && t.kind === "camera";
    t.video.style.transform = cam ? "scaleX(-1)" : "none";
  }

  if (rt.spotlightId && rt.tiles.has(rt.spotlightId)) {
    const spotlight = rt.tiles.get(rt.spotlightId)!;
    const others = all.filter((t) => t.id !== rt.spotlightId);
    setStyles(grid, { display: "grid", gridTemplateColumns: others.length > 0 ? "minmax(0,3fr) minmax(180px,1fr)" : "1fr", gridTemplateRows: "minmax(0,1fr)", gap: "8px", alignItems: "stretch", position: "relative", height: "100%" });
    grid.replaceChildren();
    const stage = el(grid.ownerDocument, "div");
    setStyles(stage, { position: "relative", minWidth: "0", minHeight: "0", height: "100%" });
    setStyles(spotlight.tile, { position: "relative", width: "100%", height: "100%", minHeight: "0", aspectRatio: "auto", border: "1px solid #2a475e" });
    stage.appendChild(spotlight.tile); grid.appendChild(stage);
    if (others.length > 0) {
      const strip = el(grid.ownerDocument, "div");
      setStyles(strip, { display: "grid", gridTemplateColumns: "1fr", gap: "8px", overflow: "auto", maxHeight: "100%", alignContent: "start", minHeight: "0" });
      for (const t of others) { setStyles(t.tile, { position: "relative", width: "100%", minHeight: "110px", aspectRatio: "16 / 9", border: "1px solid #2a475e" }); strip.appendChild(t.tile); }
      grid.appendChild(strip);
    }
    return;
  }

  grid.replaceChildren();
  for (const t of all) grid.appendChild(t.tile);
  const rect = grid.getBoundingClientRect();
  const { columns, rows } = computeGridLayout(all.length || 1, rect.width || 640, rect.height || 360);
  setStyles(grid, { display: "grid", gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`, gap: "8px", position: "relative", height: "100%", alignItems: "stretch" });
  // With more than 2 participants in the call, camera-off tiles shrink so the
  // live cameras get more visual weight.
  const distinctPeers = new Set(all.map((t) => t.peerId)).size;
  const shrinkCameraOff = distinctPeers > 2;
  for (const t of all) {
    const shrink = shrinkCameraOff && t.kind === "camera" && t.cameraOff;
    setStyles(t.tile, { position: "relative", width: "100%", height: shrink ? "55%" : "100%", minHeight: "0", aspectRatio: "auto", border: "1px solid #2a475e", alignSelf: shrink ? "center" : "stretch" });
  }
}

/**
 * Makes the overlay header draggable. Docked: moves the root via CSS, clamped
 * to the viewport. Popped out: moves the actual OS popup window with moveBy so
 * the drag works on Wayland/X11 (CSS left/top has no effect there because the
 * root is pinned to the popup viewport).
 */
function makeDraggable(win: PopupWindow, root: HTMLDivElement, handle: HTMLElement, isBlocked: () => boolean, getPopupWin: () => PopupWindow | null): void {
  let dragging = false;
  let listenWin: Window | null = null;
  let startClientX = 0; let startClientY = 0;
  let startScreenX = 0; let startScreenY = 0;
  let startLeft = 0; let startTop = 0;

  const onMove = (e: MouseEvent) => {
    if (!dragging || isBlocked()) return;
    const pw = getPopupWin();
    if (pw) {
      // Move the OS popup window itself; deltas are computed from the mousedown
      // anchor so the window tracks the cursor 1:1 even if the WM clamps moves.
      const target = computePopupMove(startScreenX, startScreenY, startClientX, startClientY, e.clientX, e.clientY);
      const dx = target.screenX - pw.screenX;
      const dy = target.screenY - pw.screenY;
      if (dx !== 0 || dy !== 0) { try { pw.moveBy(dx, dy); } catch { /* ignore */ } }
      return;
    }
    const geom = clampOverlayGeometry({
      left: startLeft + (e.clientX - startClientX),
      top: startTop + (e.clientY - startClientY),
      width: root.offsetWidth,
      height: root.offsetHeight,
    }, { width: win.innerWidth, height: win.innerHeight });
    root.style.left = `${geom.left}px`;
    root.style.top = `${geom.top}px`;
    root.style.right = "auto"; root.style.bottom = "auto";
  };
  const onUp = () => {
    dragging = false;
    if (listenWin) { listenWin.removeEventListener("mousemove", onMove); listenWin.removeEventListener("mouseup", onUp); listenWin = null; }
  };
  handle.addEventListener("mousedown", (e: MouseEvent) => {
    if (isBlocked() || (e.target as HTMLElement).closest("button,input,select")) return;
    dragging = true;
    startClientX = e.clientX; startClientY = e.clientY;
    const pw = getPopupWin();
    if (pw) {
      startScreenX = pw.screenX; startScreenY = pw.screenY;
      listenWin = pw;
    } else {
      const rect = root.getBoundingClientRect();
      startLeft = rect.left; startTop = rect.top;
      listenWin = win;
    }
    listenWin.addEventListener("mousemove", onMove);
    listenWin.addEventListener("mouseup", onUp);
  });
}

/**
 * Wayland/CEF ignores mouse-driven window dragging for pop-out windows; the
 * compositor only moves the window when the header declares an app-region.
 * While popped out the header bar gets `drag`; every interactive control
 * inside it (buttons, selects, badges) explicitly opts out with `no-drag`
 * so clicks still work. Docked, the region is neutralized again.
 */
function setHeaderAppRegion(header: HTMLDivElement, poppedOut: boolean): void {
  const region = poppedOut ? "drag" : "no-drag";
  try {
    header.style.setProperty("-webkit-app-region", region);
    header.style.setProperty("app-region", region);
    const controls = header.querySelectorAll<HTMLElement>("button, select, input");
    for (const node of Array.from(controls)) {
      node.style.setProperty("-webkit-app-region", "no-drag");
      node.style.setProperty("app-region", "no-drag");
    }
  } catch { /* ignore */ }
}

/**
 * Adds edge + corner resize handles to the overlay. Docked: dimensions and
 * position are clamped through clampOverlayGeometry (min 360x260, never
 * off-screen). Popped out: all 8 handles resize/reposition the OS popup window
 * via moveTo/resizeTo (min 360x260). Handles are hidden while fullscreen /
 * minimized.
 */
function makeResizable(win: PopupWindow, root: HTMLDivElement, isBlocked: () => boolean, onResize: () => void, getPopupWin: () => PopupWindow | null): { setVisible: (visible: boolean) => void } {
  const doc = win.document;
  const handles: HTMLDivElement[] = [];
  let resizing = false;
  let mode: ResizeMode = "se";
  let listenWin: Window | null = null;
  let startX = 0; let startY = 0;
  let startGeom: OverlayGeometry = { left: 0, top: 0, width: 0, height: 0 };

  const onMove = (e: MouseEvent) => {
    if (!resizing || isBlocked()) return;
    const dx = e.clientX - startX; const dy = e.clientY - startY;
    const pw = getPopupWin();
    if (pw) {
      // Resize the OS popup window itself. West/north drags anchor the opposite
      // edge by moving the window origin before resizing.
      const geom = computePopupResize(startGeom, mode, dx, dy);
      const targetX = (mode === "w" || mode === "sw" || mode === "nw") ? geom.left : startGeom.left;
      const targetY = (mode === "n" || mode === "ne" || mode === "nw") ? geom.top : startGeom.top;
      try {
        pw.moveTo(targetX, targetY);
        pw.resizeTo(geom.width, geom.height);
      } catch { /* ignore */ }
      onResize();
      return;
    }
    const geom: OverlayGeometry = { ...startGeom };
    if (mode === "e" || mode === "se" || mode === "ne") geom.width = startGeom.width + dx;
    if (mode === "w" || mode === "sw" || mode === "nw") { geom.left = startGeom.left + dx; geom.width = startGeom.width - dx; }
    if (mode === "s" || mode === "se" || mode === "sw") geom.height = startGeom.height + dy;
    if (mode === "n" || mode === "ne" || mode === "nw") { geom.top = startGeom.top + dy; geom.height = startGeom.height - dy; }
    const clamped = clampOverlayGeometry(geom, { width: win.innerWidth, height: win.innerHeight });
    root.style.left = `${clamped.left}px`;
    root.style.top = `${clamped.top}px`;
    root.style.width = `${clamped.width}px`;
    root.style.height = `${clamped.height}px`;
    root.style.right = "auto"; root.style.bottom = "auto";
    root.style.maxHeight = "none";
    onResize();
  };
  const onUp = () => {
    resizing = false;
    if (listenWin) { listenWin.removeEventListener("mousemove", onMove); listenWin.removeEventListener("mouseup", onUp); listenWin = null; }
  };

  const defs: Array<{ mode: ResizeMode; cursor: string; styles: Partial<CSSStyleDeclaration> }> = [
    { mode: "e", cursor: "ew-resize", styles: { top: "0", bottom: "0", right: "0", width: "6px" } },
    { mode: "w", cursor: "ew-resize", styles: { top: "0", bottom: "0", left: "0", width: "6px" } },
    { mode: "s", cursor: "ns-resize", styles: { left: "0", right: "0", bottom: "0", height: "6px" } },
    { mode: "n", cursor: "ns-resize", styles: { left: "0", right: "0", top: "0", height: "6px" } },
    { mode: "se", cursor: "nwse-resize", styles: { right: "0", bottom: "0", width: "14px", height: "14px" } },
    { mode: "sw", cursor: "nesw-resize", styles: { left: "0", bottom: "0", width: "14px", height: "14px" } },
    { mode: "ne", cursor: "nesw-resize", styles: { right: "0", top: "0", width: "14px", height: "14px" } },
    { mode: "nw", cursor: "nwse-resize", styles: { left: "0", top: "0", width: "14px", height: "14px" } },
  ];
  for (const def of defs) {
    const h = el(doc, "div");
    h.setAttribute("data-sw-resize", def.mode);
    setStyles(h, { position: "absolute", zIndex: "30", cursor: def.cursor, ...def.styles });
    h.addEventListener("mousedown", (e: MouseEvent) => {
      if (isBlocked()) return;
      e.preventDefault(); e.stopPropagation();
      resizing = true; mode = def.mode; startX = e.clientX; startY = e.clientY;
      const pw = getPopupWin();
      if (pw) {
        startGeom = { left: pw.screenX, top: pw.screenY, width: pw.outerWidth, height: pw.outerHeight };
        listenWin = pw;
      } else {
        const rect = root.getBoundingClientRect();
        startGeom = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
        listenWin = win;
      }
      listenWin.addEventListener("mousemove", onMove);
      listenWin.addEventListener("mouseup", onUp);
    });
    root.appendChild(h);
    handles.push(h);
  }
  return { setVisible: (visible: boolean) => { for (const h of handles) h.style.display = visible ? "" : "none"; } };
}

/** Copies <style>/<link rel="stylesheet"> nodes from the source document head into the popup head. */
function cloneStylesInto(targetDoc: Document, sourceWin: PopupWindow): void {
  try {
    const srcHead = sourceWin.document.head || sourceWin.document.getElementsByTagName("head")[0];
    const dstHead = targetDoc.head || targetDoc.getElementsByTagName("head")[0];
    if (!srcHead || !dstHead) return;
    for (const node of Array.from(srcHead.children)) {
      const tag = (node.tagName || "").toLowerCase();
      if (tag === "style" || tag === "link") {
        try { dstHead.appendChild(node.cloneNode(true)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

/**
 * Re-attaches every tile video's srcObject in its current ownerDocument and
 * restarts playback. Called after the overlay root is adopted by another window
 * so MediaStream tracks keep flowing across the document boundary.
 */
function rebindVideos(rt: OverlayRuntime): void {
  for (const rec of rt.tiles.values()) {
    const stream = rec.video.srcObject as MediaStream | null;
    if (!stream) continue;
    try { rec.video.srcObject = null; } catch { /* ignore */ }
    try { rec.video.srcObject = stream; } catch { /* ignore */ }
    try { void rec.video.play().catch((): void => undefined); } catch { /* ignore */ }
  }
}

/** Recreates the grid ResizeObserver against the document that currently owns the overlay root. */
function rebindGridObserver(rt: OverlayRuntime): void {
  try { rt.gridObserver?.disconnect(); } catch { /* ignore */ }
  rt.gridObserver = null;
  try {
    const ownerWin = rt.handle.root.ownerDocument?.defaultView as PopupWindow | null | undefined;
    const RO = ownerWin?.ResizeObserver;
    if (RO) {
      rt.gridObserver = new RO(() => { try { layoutTiles(rt); } catch { /* ignore */ } });
      rt.gridObserver.observe(rt.handle.videoGrid);
    }
  } catch { /* ignore */ }
}

function buildOverlay(doc: Document, roomId: string): { handle: OverlayHandle; hangupBtn: HTMLButtonElement; inviteBtn: HTMLButtonElement; roomBadge: HTMLButtonElement; timerEl: HTMLDivElement; header: HTMLDivElement; controls: HTMLDivElement; bodyEl: HTMLDivElement; title: HTMLDivElement; popoutBtn: HTMLButtonElement; minimizeBtn: HTMLButtonElement; micBtnMin: HTMLButtonElement; fullscreenBtn: HTMLButtonElement; voiceBtn: HTMLButtonElement; fitBtn: HTMLButtonElement; camQualitySel: HTMLSelectElement; screenQualitySel: HTMLSelectElement; settingsBtn: HTMLButtonElement; settingsPop: HTMLDivElement; } {
  const root = el(doc, "div"); root.id = "steam-webrtc-overlay"; root.setAttribute("data-sw-root", "1");
  setStyles(root, { position: "fixed", right: "20px", bottom: "20px", width: "min(920px, calc(100vw - 40px))", maxHeight: "calc(100vh - 40px)", backgroundColor: "#171a21", border: "1px solid #2a475e", borderRadius: "6px", boxShadow: "0 12px 32px rgba(0,0,0,0.7)", zIndex: "2147483000", color: "#c7d5e0", fontFamily: '"Motiva Sans", Arial, sans-serif', overflow: "hidden", display: "flex", flexDirection: "column", boxSizing: "border-box" });
  const header = el(doc, "div");
  setStyles(header, { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 12px", backgroundColor: "#1b2838", borderBottom: "1px solid #2a475e", cursor: "move", userSelect: "none", gap: "8px", transition: "opacity 0.25s ease", flexShrink: "0" });
  const titleWrap = el(doc, "div"); setStyles(titleWrap, { display: "flex", alignItems: "center", gap: "8px", minWidth: "0", flexWrap: "wrap" });
  const title = el(doc, "div"); title.textContent = "Steam WebRTC"; setStyles(title, { fontSize: "13px", fontWeight: "700", color: "#dce6ee", whiteSpace: "nowrap" });
  const roomBadge = makeButton(doc, `Rum: ${roomId}`, "rgba(102,192,244,0.08)");
  setStyles(roomBadge, { fontSize: "10px", color: "#66c0f4", padding: "2px 8px", border: "1px solid #2a475e", borderRadius: "3px", backgroundColor: "rgba(102,192,244,0.08)" });
  roomBadge.title = "Klicka för att kopiera rumskod";
  const timerEl = el(doc, "div"); timerEl.textContent = "00:00";
  setStyles(timerEl, { fontSize: "11px", color: "#8f98a0", fontVariantNumeric: "tabular-nums", minWidth: "40px" });
  titleWrap.append(title, roomBadge, timerEl);
  const headerActions = el(doc, "div"); setStyles(headerActions, { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" });
  headerActions.setAttribute("data-sw-header-actions", "1");
  const micBtnMin = makeButton(doc, "Mikrofon", "#2a475e"); micBtnMin.style.display = "none"; styleIconButton(micBtnMin); setIconButton(micBtnMin, "mic", "Mikrofon: PÅ");
  const inviteBtn = makeButton(doc, "Bjud in", "#2a475e"); inviteBtn.style.border = "1px solid #3d6c8f"; styleIconButton(inviteBtn); setIconButton(inviteBtn, "userPlus", "Bjud in");
  const popoutBtn = makeButton(doc, "Eget fönster", "#2a475e"); popoutBtn.style.border = "1px solid #3d6c8f"; styleIconButton(popoutBtn); setIconButton(popoutBtn, "popout", "Eget fönster");
  const minimizeBtn = makeButton(doc, "Minimera", "#3a3f46"); minimizeBtn.style.border = "1px solid #3d6c8f"; styleIconButton(minimizeBtn); setIconButton(minimizeBtn, "minimize", "Minimera");
  const fullscreenBtn = makeButton(doc, "Fullskärm", "#2a475e"); fullscreenBtn.style.border = "1px solid #3d6c8f"; styleIconButton(fullscreenBtn); setIconButton(fullscreenBtn, "fullscreen", "Fullskärm");
  const hangupBtn = makeButton(doc, "Lägg på", "#a33b3b"); hangupBtn.style.border = "1px solid #c94f4f"; styleIconButton(hangupBtn); setIconButton(hangupBtn, "hangup", "Lägg på");
  headerActions.append(micBtnMin, inviteBtn, popoutBtn, minimizeBtn, fullscreenBtn, hangupBtn); header.append(titleWrap, headerActions);
  const body = el(doc, "div"); setStyles(body, { padding: "10px", display: "flex", flexDirection: "column", gap: "8px", overflow: "hidden", flex: "1 1 auto", minHeight: "0" });
  body.setAttribute("data-sw-body", "1");
  const statusEl = el(doc, "div"); setStyles(statusEl, { fontSize: "12px", color: "#66c0f4", minHeight: "16px", flexShrink: "0" }); statusEl.textContent = "Initierar...";
  const noticeEl = el(doc, "div"); noticeEl.setAttribute("data-sw-notice", "1");
  setStyles(noticeEl, { display: "none", fontSize: "11px", color: "#f0c674", backgroundColor: "rgba(240,198,116,0.08)", border: "1px solid rgba(240,198,116,0.3)", padding: "6px 8px", borderRadius: "3px", flexShrink: "0", alignItems: "center", justifyContent: "space-between", gap: "8px" });
  const noticeText = el(doc, "div"); noticeText.setAttribute("data-sw-notice-text","1"); noticeText.style.flex = "1 1 auto"; noticeText.style.whiteSpace = "pre-wrap"; noticeEl.appendChild(noticeText);
  const noticeClose = el(doc, "button"); noticeClose.type = "button"; noticeClose.textContent = "×"; noticeClose.title = "Dölj";
  setStyles(noticeClose, { background: "none", border: "none", color: "#f0c674", fontSize: "16px", cursor: "pointer", lineHeight: "1", padding: "0 2px", flex: "0 0 auto" });
  noticeClose.onclick = (e) => { e.preventDefault(); e.stopPropagation(); noticeEl.style.display = "none"; noticeText.textContent = ""; };
  noticeEl.appendChild(noticeClose);
  const videoGrid = el(doc, "div"); setStyles(videoGrid, { position: "relative", width: "100%", minHeight: "0", backgroundColor: "#0e141b", borderRadius: "4px", flex: "1 1 auto", overflow: "hidden" });
  const controls = el(doc, "div"); setStyles(controls, { display: "flex", gap: "6px", flexWrap: "nowrap", alignItems: "flex-end", overflowX: "auto", overflowY: "hidden", transition: "opacity 0.25s ease", flexShrink: "0", paddingBottom: "2px" });
  const voiceBtn = makeButton(doc, "Röstisolering", "#2a475e"); styleIconButton(voiceBtn); setIconButton(voiceBtn, "voice", "Röstisolering: PÅ");
  const muteBtn = makeButton(doc, "Mikrofon", "#2a475e"); styleIconButton(muteBtn); setIconButton(muteBtn, "mic", "Mikrofon: PÅ");
  const cameraBtn = makeButton(doc, "Kamera", "#2a475e"); styleIconButton(cameraBtn); setIconButton(cameraBtn, "video", "Kamera: PÅ");
  const screenBtn = makeButton(doc, "Dela skärm", "#2a475e"); styleIconButton(screenBtn); setIconButton(screenBtn, "screen", "Dela skärm");
  const fitBtn = makeButton(doc, "Anpassa", "#2a475e"); styleIconButton(fitBtn); setIconButton(fitBtn, "fitContain", "Anpassa");
  const micSel = makeSelect(doc, "Mikrofon"); const camSel = makeSelect(doc, "Kamera"); const speakerSel = makeSelect(doc, "Högtalare");
  const camQualitySel = makeSelect(doc, "Kamerakvalitet"); const screenQualitySel = makeSelect(doc, "Skärmkvalitet");
  camSel.select.setAttribute("data-sw-select", "camera");
  // Device/quality selects live in a floating settings popover (gear button), not the toolbar row.
  const settingsBtn = makeButton(doc, "Inställningar", "#2a475e"); settingsBtn.style.border = "1px solid #3d6c8f"; styleIconButton(settingsBtn); setIconButton(settingsBtn, "gear", "Inställningar");
  settingsBtn.setAttribute("data-sw-settings-btn", "1");
  const settingsPop = el(doc, "div"); settingsPop.setAttribute("data-sw-settings-pop", "1");
  setStyles(settingsPop, { position: "absolute", right: "12px", bottom: "48px", display: "none", flexDirection: "column", gap: "8px", padding: "10px", backgroundColor: "#1b2838", border: "1px solid #3d6c8f", borderRadius: "4px", boxShadow: "0 10px 24px rgba(0,0,0,0.6)", zIndex: "40", minWidth: "220px", maxWidth: "calc(100% - 24px)", maxHeight: "240px", overflowY: "auto" });
  for (const w of [micSel.wrap, camSel.wrap, speakerSel.wrap, camQualitySel.wrap, screenQualitySel.wrap]) { w.style.flex = "0 0 auto"; w.style.width = "100%"; }
  settingsPop.append(micSel.wrap, camSel.wrap, speakerSel.wrap, camQualitySel.wrap, screenQualitySel.wrap);
  controls.append(voiceBtn, muteBtn, cameraBtn, screenBtn, fitBtn, settingsBtn);
  body.append(statusEl, noticeEl, videoGrid, controls, settingsPop); root.append(header, body);
  return { handle: { root, statusEl, videoGrid, muteBtn, cameraBtn, screenBtn, fullscreenBtn, micSelect: micSel.select, camSelect: camSel.select, speakerSelect: speakerSel.select, camQualitySel: camQualitySel.select, screenQualitySel: screenQualitySel.select, noticeEl, destroy: () => root.remove() }, hangupBtn, inviteBtn, roomBadge, timerEl, header, controls, bodyEl: body, title, popoutBtn, minimizeBtn, micBtnMin, fullscreenBtn, voiceBtn, fitBtn, camQualitySel: camQualitySel.select, screenQualitySel: screenQualitySel.select, settingsBtn, settingsPop };
}

function addMenuButton(doc: Document, menu: HTMLDivElement, label: string, onClick: () => void): HTMLButtonElement {
  const b = makeButton(doc, label, "#2a475e"); b.style.textAlign = "left"; b.style.width = "100%";
  b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); onClick(); menu.style.display = "none"; };
  menu.appendChild(b); return b;
}

function ensureMiniChat(rt: OverlayRuntime, doc: Document): { wrap: HTMLDivElement; title: HTMLDivElement; input: HTMLInputElement; target: string } {
  if (rt.miniChat) return rt.miniChat;
  const wrap = el(doc, "div"); setStyles(wrap, { display: "none", flexDirection: "column", gap: "6px", padding: "8px", borderTop: "1px solid #2a475e", backgroundColor: "#141a21" });
  const row = el(doc, "div"); setStyles(row, { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" });
  const title = el(doc, "div"); title.textContent = "Chatta"; setStyles(title, { fontSize: "11px", color: "#c7d5e0", fontWeight: "600" });
  const close = makeButton(doc, "Stäng", "#3a3f46"); close.onclick = () => { wrap.style.display = "none"; }; row.append(title, close);
  const inputRow = el(doc, "div"); setStyles(inputRow, { display: "flex", gap: "6px", alignItems: "center" });
  const input = el(doc, "input"); input.type = "text"; input.placeholder = "Skriv ett meddelande...";
  setStyles(input, { flex: "1 1 auto", minWidth: "0", backgroundColor: "#1b2838", color: "#c7d5e0", border: "1px solid #3d6c8f", borderRadius: "3px", padding: "6px 8px", fontSize: "12px", fontFamily: '"Motiva Sans", Arial, sans-serif' });
  const send = makeButton(doc, "Skicka", "#2a475e"); inputRow.append(input, send);
  const status = el(doc, "div"); setStyles(status, { fontSize: "10px", color: "#8f98a0", minHeight: "12px" });
  const doSend = async () => {
    const target = rt.miniChat?.target || ""; const msg = input.value.trim(); if (!target || !msg) return;
    send.disabled = true; status.textContent = `Skickar till ${target}...`;
    const ok = await sendDirectSteamMessage(target, msg); send.disabled = false;
    if (ok) { input.value = ""; status.textContent = `Skickat till ${target}.`; }
    else {
      // Browser guests have no Steam chat target: fall back to the in-room chat.
      status.textContent = "Direktmeddelande gick inte. Öppnar rumschatten.";
      rt.openRoomChat?.();
    }
  };
  send.onclick = (e) => { e.preventDefault(); e.stopPropagation(); void doSend(); };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void doSend(); } });
  wrap.append(row, inputRow, status); rt.handle.root.appendChild(wrap);
  rt.miniChat = { wrap, title, input, target: "" }; return rt.miniChat;
}
function openMiniChat(rt: OverlayRuntime, targetName: string): void {
  const mc = ensureMiniChat(rt, rt.win.document); mc.target = targetName; mc.title.textContent = `Chatta med ${targetName}`; mc.wrap.style.display = "flex"; mc.input.focus();
}

function updateChatBadge(chat: NonNullable<OverlayRuntime["roomChat"]>): void {
  const count = chat.unread;
  chat.badge.textContent = count > 99 ? "99+" : String(count);
  chat.badge.style.display = count > 0 ? "inline-block" : "none";
  chat.button.title = count > 0 ? `Rumschatt (${count} nya)` : "Rumschatt";
}

function appendChatRow(rt: OverlayRuntime, message: { senderId: string; senderName: string; text: string; timestamp: number }, localPeerId: string | null): void {
  const chat = rt.roomChat; if (!chat) return;
  const doc = rt.win.document;
  const row = el(doc, "div");
  setStyles(row, { display: "flex", flexDirection: "column", gap: "2px", padding: "4px 6px", borderRadius: "3px", backgroundColor: message.senderId === localPeerId ? "rgba(102,192,244,0.08)" : "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.05)" });
  const meta = el(doc, "div");
  setStyles(meta, { display: "flex", justifyContent: "space-between", gap: "8px", fontSize: "10px", color: "#8f98a0" });
  const author = el(doc, "span"); author.textContent = authorLabel(message, localPeerId);
  setStyles(author, { color: message.senderId === localPeerId ? "#66c0f4" : "#c7d5e0", fontWeight: "600", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });
  const time = el(doc, "span"); time.textContent = formatChatTime(message.timestamp); time.style.flex = "0 0 auto";
  meta.append(author, time);
  const text = el(doc, "div"); text.textContent = message.text;
  setStyles(text, { fontSize: "12px", color: "#dce6ee", whiteSpace: "pre-wrap", overflowWrap: "anywhere" });
  row.append(meta, text); chat.list.appendChild(row);
  while (chat.list.children.length > 300) chat.list.firstElementChild?.remove();
  chat.list.scrollTop = chat.list.scrollHeight;
}

function openRoomChat(rt: OverlayRuntime): void {
  const chat = rt.roomChat; if (!chat) return;
  chat.wrap.style.display = "flex";
  chat.unread = 0; updateChatBadge(chat);
  chat.list.scrollTop = chat.list.scrollHeight;
  rt.win.setTimeout(() => chat.input.focus(), 0);
}

function closeRoomChat(rt: OverlayRuntime): void {
  if (rt.roomChat) rt.roomChat.wrap.style.display = "none";
}

function ensureRoomChat(rt: OverlayRuntime, doc: Document): NonNullable<OverlayRuntime["roomChat"]> {
  if (rt.roomChat) return rt.roomChat;

  const button = makeButton(doc, "Rumschatt", "#2a475e");
  setStyles(button, { position: "relative", border: "1px solid #3d6c8f" }); styleIconButton(button); setIconButton(button, "chat", "Rumschatt");
  const badge = el(doc, "span");
  setStyles(badge, { display: "none", minWidth: "16px", height: "16px", lineHeight: "16px", padding: "0 4px", borderRadius: "8px", backgroundColor: "#c94f4f", color: "#fff", fontSize: "9px", fontWeight: "700", position: "absolute", top: "-6px", right: "-6px", textAlign: "center", boxShadow: "0 1px 4px rgba(0,0,0,0.6)" });
  button.appendChild(badge);

  const wrap = el(doc, "div");
  setStyles(wrap, { display: "none", flexDirection: "column", gap: "6px", borderTop: "1px solid #2a475e", backgroundColor: "#141a21", maxHeight: "220px", flex: "0 0 auto", minHeight: "0" });
  const head = el(doc, "div");
  setStyles(head, { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "6px 8px 0" });
  const title = el(doc, "div"); title.textContent = "Rumschatt"; setStyles(title, { fontSize: "11px", color: "#c7d5e0", fontWeight: "600" });
  const close = makeButton(doc, "Stäng", "#3a3f46"); close.onclick = (e) => { e.preventDefault(); e.stopPropagation(); closeRoomChat(rt); };
  head.append(title, close);

  const list = el(doc, "div");
  setStyles(list, { display: "flex", flexDirection: "column", gap: "4px", overflowY: "auto", minHeight: "60px", maxHeight: "150px", padding: "0 8px" });

  const inputRow = el(doc, "div");
  setStyles(inputRow, { display: "flex", gap: "6px", alignItems: "center", padding: "0 8px 8px" });
  const input = el(doc, "input"); input.type = "text"; input.placeholder = "Skriv till alla i rummet..."; input.maxLength = 500;
  setStyles(input, { flex: "1 1 auto", minWidth: "0", backgroundColor: "#1b2838", color: "#c7d5e0", border: "1px solid #3d6c8f", borderRadius: "3px", padding: "6px 8px", fontSize: "12px", fontFamily: '"Motiva Sans", Arial, sans-serif' });
  const send = makeButton(doc, "Skicka", "#2a475e");
  const status = el(doc, "div"); setStyles(status, { fontSize: "10px", color: "#8f98a0", minHeight: "12px", padding: "0 8px 4px" });

  const doSend = (): void => {
    const state = rt.getState?.() || null;
    if (!state) { status.textContent = "Inte ansluten till rummet än."; return; }
    const msg = sendChatMessage(state, input.value);
    if (!msg) { status.textContent = "Skriv ett meddelande först (max 500 tecken)."; return; }
    input.value = ""; status.textContent = "";
  };
  send.onclick = (e) => { e.preventDefault(); e.stopPropagation(); doSend(); };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); doSend(); } });

  inputRow.append(input, send);
  wrap.append(head, list, inputRow, status);

  const actions = rt.handle.root.querySelector("[data-sw-header-actions]") as HTMLElement | null;
  if (actions) actions.insertBefore(button, actions.firstChild); else rt.handle.root.appendChild(button);
  const body = rt.handle.root.querySelector("[data-sw-body]") as HTMLElement | null;
  (body || rt.handle.root).appendChild(wrap);

  button.onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    if (wrap.style.display === "flex") closeRoomChat(rt); else openRoomChat(rt);
  };

  rt.roomChat = { wrap, list, input, send, button, badge, unread: 0 };
  updateChatBadge(rt.roomChat);
  return rt.roomChat;
}

function closeAllMenus(rt: OverlayRuntime): void { for (const t of rt.tiles.values()) t.menu.style.display = "none"; }

/**
 * Floating settings popover for the device/quality selects: toggled by the gear
 * button in the bottom bar, closed on outside click or Escape. The popover node
 * itself lives inside the overlay body, so it is removed together with the root.
 */
function setupSettingsPopover(rt: OverlayRuntime, gearBtn: HTMLButtonElement, pop: HTMLDivElement): void {
  const doc = rt.win.document;
  const close = (): void => { pop.style.display = "none"; };
  gearBtn.onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    if (pop.style.display === "flex") close(); else pop.style.display = "flex";
  };
  rt.settingsCloser = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest("[data-sw-settings-pop]") || target.closest("[data-sw-settings-btn]")) return;
    close();
  };
  doc.addEventListener("click", rt.settingsCloser, true);
  rt.settingsEscHandler = (e: KeyboardEvent) => {
    if (e.key === "Escape" && pop.style.display === "flex") { e.preventDefault(); e.stopPropagation(); close(); }
  };
  doc.addEventListener("keydown", rt.settingsEscHandler, true);
  rt.settingsPopover = pop;
}

/**
 * Per-participant incoming quality limiter: a select on every remote tile that
 * sends a validated quality-request packet to that peer, capping the resolution
 * of the video they send us (applied only on that peer's connection).
 */
function addIncomingQualityControl(rt: OverlayRuntime, menu: HTMLDivElement, rec: TileRecord): void {
  const doc = rt.win.document;
  const wrap = el(doc, "div"); setStyles(wrap, { display: "flex", flexDirection: "column", gap: "2px", padding: "4px 2px" });
  const lab = el(doc, "span"); lab.textContent = "Mottagen kvalitet"; setStyles(lab, { fontSize: "10px", color: "#8f98a0" });
  const sel = el(doc, "select");
  setStyles(sel, { width: "100%", backgroundColor: "#1b2838", color: "#c7d5e0", border: "1px solid #3d6c8f", borderRadius: "3px", padding: "4px 6px", fontSize: "11px", fontFamily: '"Motiva Sans", Arial, sans-serif' });
  for (const mh of QUALITY_MAX_HEIGHTS) {
    const o = doc.createElement("option"); o.value = String(mh); o.textContent = qualityLabel(mh); sel.appendChild(o);
  }
  sel.value = "0";
  sel.title = "Begär att denna deltagare skickar video i lägre upplösning (bara din mottagare påverkas).";
  sel.onchange = () => {
    const mh = Number(sel.value) as QualityMaxHeight;
    const state = rt.getState?.();
    if (!state) return;
    const ok = sendQualityRequestToPeer(state, rec.peerId, mh);
    const flash = rt.statusFlash;
    if (flash) flash.show(ok ? `Kvalitetsbegäran (${qualityLabel(mh)}) skickad till ${rec.displayName}.` : "Kunde inte skicka kvalitetsbegäran.", ok);
  };
  sel.onclick = (e) => e.stopPropagation();
  wrap.append(lab, sel); menu.appendChild(wrap);
}

function addVolumeControl(doc: Document, menu: HTMLDivElement, rec: TileRecord): HTMLDivElement {
  const wrap = el(doc, "div"); setStyles(wrap, { display: "flex", flexDirection: "column", gap: "2px", padding: "4px 2px" });
  const row = el(doc, "div"); setStyles(row, { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" });
  const lab = el(doc, "span"); lab.textContent = "Volym"; setStyles(lab, { fontSize: "10px", color: "#8f98a0" });
  const val = el(doc, "span"); val.textContent = `${Math.round(rec.video.volume * 100)}%`; setStyles(val, { fontSize: "10px", color: "#c7d5e0" });
  row.append(lab, val);
  const slider = el(doc, "input"); slider.type = "range"; slider.min = "0"; slider.max = "100"; slider.value = String(Math.round((rec.video.muted ? 0 : rec.video.volume) * 100));
  setStyles(slider, { width: "100%" });
  slider.oninput = () => { const v = Math.max(0, Math.min(100, Number(slider.value))) / 100; rec.video.volume = v; if (v > 0 && rec.video.muted && rec.mutedBadge.style.display === "none") rec.video.muted = false; val.textContent = `${Math.round(v * 100)}%`; };
  slider.onclick = (e) => e.stopPropagation();
  wrap.append(row, slider); menu.appendChild(wrap); return wrap;
}

function setupTileMenu(rt: OverlayRuntime, rec: TileRecord): void {
  const doc = rt.win.document; const menu = rec.menu; menu.replaceChildren();
  const label = el(doc, "div"); label.textContent = rec.kind === "screen" ? `${rec.displayName}` : rec.displayName;
  setStyles(label, { fontSize: "10px", color: "#8f98a0", padding: "2px 2px 4px 2px", borderBottom: "1px solid #2a475e", marginBottom: "2px" }); menu.appendChild(label);
  addMenuButton(doc, menu, rt.spotlightId === rec.id ? "Visa i rutnät" : "Visa stort", () => { rt.spotlightId = rt.spotlightId === rec.id ? null : rec.id; layoutTiles(rt); setupTileMenu(rt, rec); });
  if (rec.peerId !== "local") {
    addMenuButton(doc, menu, rec.video.muted ? "Slå på ljud" : "Tysta", () => {
      const muted = !rec.video.muted;
      for (const t of rt.tiles.values()) { if (t.peerId !== rec.peerId) continue; t.video.muted = muted; t.mutedBadge.style.display = muted ? "block" : "none"; }
    });
    addVolumeControl(doc, menu, rec);
    addIncomingQualityControl(rt, menu, rec);
    const chatName = rec.displayName.replace(/ \(skärm\)$/, "");
    if (rec.isGuest) {
      addMenuButton(doc, menu, "Chatta i rummet", () => openRoomChat(rt));
    } else {
      addMenuButton(doc, menu, "Chatta", () => openMiniChat(rt, chatName));
    }
  }
  rec.tile.onclick = (e) => {
    const target = e.target as HTMLElement; if (target.closest("button,select,input")) return;
    const wasOpen = menu.style.display === "flex"; closeAllMenus(rt); menu.style.display = wasOpen ? "none" : "flex"; e.stopPropagation();
  };
}

function classifyQuality(rttMs: number | null, lossPct: number | null): { bars: number; color: string; text: string } {
  if (rttMs == null && lossPct == null) return { bars: 1, color: "#8f98a0", text: "Ingen data" };
  const rtt = rttMs ?? 9999; const loss = lossPct ?? 0;
  if (rtt < 120 && loss < 1) return { bars: 4, color: "#7ed957", text: "Bra" };
  if (rtt < 250 && loss < 5) return { bars: 3, color: "#b7d957", text: "OK" };
  if (rtt < 500 && loss < 15) return { bars: 2, color: "#f0c674", text: "Svag" };
  return { bars: 1, color: "#e06c75", text: "Dålig" };
}

async function pollStatsOnce(rt: OverlayRuntime, state: CallState): Promise<void> {
  const doc = rt.win.document;
  const localCam = rt.tiles.get(tileId("local", "camera"));
  if (localCam) setSignalBadge(doc, localCam.signalBadge, 4, "#7ed957", state.screenStream ? "Lokal (skärmdelning aktiv)" : "Lokal");
  const localScreen = rt.tiles.get(tileId("local", "screen"));
  if (localScreen) setSignalBadge(doc, localScreen.signalBadge, 4, "#7ed957", "Din skärm");
  for (const [peerId, p] of state.participants.entries()) {
    const pc = getPrimaryPeerConnectionForParticipant(p);
    let rttMs: number | null = null; let lossPct: number | null = null; let bytes = 0; let packetsLost = 0; let packetsReceived = 0;
    if (pc) {
      try {
        const stats = await pc.getStats();
        stats.forEach((report) => {
          const r = report as RTCStats & Record<string, unknown>;
          if (r.type === "candidate-pair" && (r.state === "succeeded" || r.nominated === true) && typeof r.currentRoundTripTime === "number") rttMs = Math.round((r.currentRoundTripTime as number) * 1000);
          if (r.type === "remote-inbound-rtp" && typeof r.roundTripTime === "number" && rttMs == null) rttMs = Math.round((r.roundTripTime as number) * 1000);
          if (r.type === "inbound-rtp" && (r.kind === "video" || r.kind === "audio")) {
            if (typeof r.bytesReceived === "number") bytes += r.bytesReceived as number;
            if (typeof r.packetsLost === "number") packetsLost += Math.max(0, r.packetsLost as number);
            if (typeof r.packetsReceived === "number") packetsReceived += Math.max(0, r.packetsReceived as number);
          }
        });
        if (packetsLost + packetsReceived > 0) lossPct = (packetsLost / (packetsLost + packetsReceived)) * 100;
        const q = classifyQuality(rttMs, lossPct);
        const details = `${q.text}${rttMs != null ? ` · ${rttMs} ms` : ""}${lossPct != null ? ` · förlust ${lossPct.toFixed(1)}%` : ""}${bytes > 0 ? ` · ${(bytes / 1024 / 1024).toFixed(1)} MB` : ""}`;
        const cam = rt.tiles.get(tileId(peerId, "camera")); if (cam) setSignalBadge(doc, cam.signalBadge, q.bars, q.color, details);
        const scr = rt.tiles.get(tileId(peerId, "screen")); if (scr) setSignalBadge(doc, scr.signalBadge, q.bars, q.color, details);
        continue;
      } catch { /* ignore */ }
    }
    const cam = rt.tiles.get(tileId(peerId, "camera")); if (cam) setSignalBadge(doc, cam.signalBadge, 1, "#8f98a0", "Ingen anslutningsdata");
    const scr = rt.tiles.get(tileId(peerId, "screen")); if (scr) setSignalBadge(doc, scr.signalBadge, 1, "#8f98a0", "Ingen anslutningsdata");
  }
}

function startStatsPolling(rt: OverlayRuntime, getState: () => CallState | null): void {
  stopStatsPolling(rt);
  const tick = () => { const s = getState(); if (s) void pollStatsOnce(rt, s); };
  tick(); rt.statsTimer = rt.win.setInterval(tick, 3000);
}
function stopStatsPolling(rt: OverlayRuntime): void { if (rt.statsTimer != null) { rt.win.clearInterval(rt.statsTimer); rt.statsTimer = null; } }

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60); const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
function startCallTimer(rt: OverlayRuntime, timerEl: HTMLDivElement): void {
  rt.callStartedAt = Date.now();
  const tick = () => { timerEl.textContent = formatDuration(Date.now() - rt.callStartedAt); };
  tick();
  rt.callTimer = rt.win.setInterval(tick, 1000);
}
function stopCallTimer(rt: OverlayRuntime): void { if (rt.callTimer != null) { rt.win.clearInterval(rt.callTimer); rt.callTimer = null; } }

async function copyText(win: PopupWindow, text: string): Promise<boolean> {
  try { await win.navigator.clipboard.writeText(text); return true; } catch { /* ignore */ }
  try {
    const doc = win.document; const ta = doc.createElement("textarea"); ta.value = text; ta.style.position = "fixed"; ta.style.left = "-9999px";
    (doc.body || doc.documentElement).appendChild(ta); ta.focus(); ta.select(); const ok = doc.execCommand("copy"); ta.remove(); return ok;
  } catch { return false; }
}

function isTextEntryTarget(target: EventTarget | null, doc: Document): boolean {
  const node = (target as HTMLElement | null) || (doc.activeElement as HTMLElement | null);
  if (!node) return false;
  const tag = (node.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if ((node as HTMLElement).isContentEditable) return true;
  return false;
}

function createAudioMeter(win: PopupWindow, stream: MediaStream): AudioMeter | null {
  try {
    const Ctx = (win as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
      || (win as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    const ctx = new Ctx();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512; analyser.smoothingTimeConstant = 0.6;
    const source = ctx.createMediaStreamSource(stream);
    source.connect(analyser);
    if (ctx.state === "suspended") void ctx.resume().catch((): void => undefined);
    return { ctx, analyser, source, data: new Uint8Array(new ArrayBuffer(analyser.fftSize)) as Uint8Array<ArrayBuffer> };
  } catch { return null; }
}

function closeAudioMeter(meter: AudioMeter | null | undefined): void {
  if (!meter) return;
  try { meter.source.disconnect(); } catch { /* ignore */ }
  try { meter.analyser.disconnect(); } catch { /* ignore */ }
  try { if (meter.ctx.state !== "closed") void meter.ctx.close().catch((): void => undefined); } catch { /* ignore */ }
}

function ensureAudioMeter(rt: OverlayRuntime, peerKey: string, stream: MediaStream | null): void {
  const existing = rt.audioMeters.get(peerKey);
  if (!stream || stream.getAudioTracks().length === 0) {
    if (existing) { closeAudioMeter(existing); rt.audioMeters.delete(peerKey); }
    return;
  }
  const trackIds = stream.getAudioTracks().map((t) => t.id).join(",");
  const stamp = (existing as unknown as { __trackIds?: string } | undefined)?.__trackIds;
  if (existing && stamp === trackIds) return;
  if (existing) closeAudioMeter(existing);
  const meter = createAudioMeter(rt.win, stream);
  if (meter) { (meter as unknown as { __trackIds?: string }).__trackIds = trackIds; rt.audioMeters.set(peerKey, meter); }
}

function getMeterLevel(meter: AudioMeter): number {
  meter.analyser.getByteTimeDomainData(meter.data);
  let sum = 0;
  for (let i = 0; i < meter.data.length; i++) { const v = (meter.data[i] - 128) / 128; sum += v * v; }
  return Math.sqrt(sum / meter.data.length);
}

function updateActiveSpeaker(rt: OverlayRuntime): void {
  let bestPeer: string | null = null;
  let bestLevel = 0.02; // noise threshold
  for (const [peerId, meter] of rt.audioMeters.entries()) {
    const level = getMeterLevel(meter);
    if (level > bestLevel) { bestLevel = level; bestPeer = peerId; }
  }
  rt.activeSpeakerPeerId = bestPeer;
  for (const tile of rt.tiles.values()) {
    if (tile.kind !== "camera") { tile.tile.style.boxShadow = "none"; continue; }
    const speaking = tile.peerId === bestPeer;
    tile.tile.style.boxShadow = speaking ? "0 0 0 2px #66c0f4, 0 0 14px rgba(102,192,244,0.55)" : "none";
    if (speaking) tile.tile.style.borderColor = "#66c0f4";
    else tile.tile.style.borderColor = "#2a475e";
  }
}

function stopAllAudioMeters(rt: OverlayRuntime): void {
  for (const meter of rt.audioMeters.values()) closeAudioMeter(meter);
  rt.audioMeters.clear();
}

function setControlsVisible(rt: OverlayRuntime, visible: boolean, header: HTMLDivElement, controls: HTMLDivElement): void {
  rt.controlsVisible = visible;
  const v = visible ? "visible" : "hidden";
  const o = visible ? "1" : "0";
  for (const node of [header, controls]) { node.style.opacity = o; node.style.pointerEvents = visible ? "auto" : "none"; node.style.visibility = v; }
  rt.handle.root.style.cursor = visible ? "" : "none";
}

function resetIdleTimer(rt: OverlayRuntime, header: HTMLDivElement, controls: HTMLDivElement): void {
  if (rt.idleTimer != null) { rt.win.clearTimeout(rt.idleTimer); rt.idleTimer = null; }
  if (!rt.fullscreen) { setControlsVisible(rt, true, header, controls); return; }
  setControlsVisible(rt, true, header, controls);
  rt.idleTimer = rt.win.setTimeout(() => {
    if (rt.fullscreen) setControlsVisible(rt, false, header, controls);
  }, 2500);
}

function getFriendsForInvite(win: PopupWindow): string[] {
  const names = new Set<string>();
  // Discover friend names across ALL open Steam windows: the overlay's own
  // window, the opener/main window, the top window, and every chat popup
  // registered with the popup managers (SharedJSContext).
  const docs: Document[] = [];
  const seenDocs = new Set<unknown>();
  const addDoc = (d: Document | null | undefined) => {
    if (!d || seenDocs.has(d)) return;
    seenDocs.add(d);
    docs.push(d);
  };
  addDoc(win.document);
  try { addDoc((win as unknown as Window & typeof globalThis).opener?.document); } catch { /* ignore */ }
  try { addDoc((win as unknown as Window & typeof globalThis).top?.document); } catch { /* ignore */ }
  try {
    for (const w of getAllChatPopups()) addDoc(w.document);
  } catch { /* ignore */ }
  try {
    const g = window as unknown as { g_PopupManager?: unknown; g_PopupManagerManager?: unknown };
    for (const pm of [g.g_PopupManager, g.g_PopupManagerManager]) {
      const m = pm as Record<string, unknown> | null;
      const getExisting = m?.GetExistingPopups;
      if (typeof getExisting === "function") {
        const arr = (getExisting as () => unknown[]).call(m);
        if (Array.isArray(arr)) {
          for (const p of arr) {
            const pr = p as Record<string, unknown> | null;
            const w = (pr?.m_popup || pr?.window || pr) as PopupWindow | null;
            if (w?.document) addDoc(w.document);
          }
        }
      }
    }
  } catch { /* ignore */ }
  const selectors = [
    ".personanameandstatus_playerName",
    "[class*='personanameandstatus_playerName']",
    "[class*='friend'] [class*='personaName']",
    "[data-persona-name]",
  ];
  for (const doc of docs) {
    for (const sel of selectors) {
      let nodes: Element[] = [];
      try { nodes = Array.from(doc.querySelectorAll(sel)); } catch { continue; }
      for (const node of nodes) {
        const eln = node as HTMLElement;
        const text = (eln.textContent || eln.getAttribute("data-persona-name") || "").trim();
        if (!text || text.length < 2 || text.length > 40) continue;
        if (/^(steam|online|offline|away|busy|in-game|videosamtal)$/i.test(text)) continue;
        if (eln.closest("[class*='currentUser'], .currentuser_avatar, .AvatarAndUser")) continue;
        names.add(text);
      }
    }
  }
  return Array.from(names).sort((a, b) => a.localeCompare(b, "sv"));
}

function closeInvitePopover(rt: OverlayRuntime): void {
  if (rt.invitePopover) { rt.invitePopoverFlash?.cancel(); rt.invitePopoverFlash = null; rt.invitePopover.remove(); rt.invitePopover = null; }
}

function openInvitePopover(rt: OverlayRuntime, anchor: HTMLElement, roomId: string): void {
  if (rt.invitePopover) { closeInvitePopover(rt); return; }
  const doc = rt.win.document;
  const pop = el(doc, "div");
  setStyles(pop, { position: "absolute", top: "44px", right: "12px", width: "min(340px, calc(100vw - 60px))", maxHeight: "360px", overflow: "hidden", display: "flex", flexDirection: "column", gap: "6px", padding: "8px", backgroundColor: "#1b2838", border: "1px solid #3d6c8f", borderRadius: "4px", boxShadow: "0 10px 24px rgba(0,0,0,0.6)", zIndex: "50" });
  const title = el(doc, "div"); title.textContent = "Bjud in vän / webblänk"; setStyles(title, { fontSize: "12px", color: "#dce6ee", fontWeight: "700" });

  const urlRow = el(doc, "div"); setStyles(urlRow, { display: "none", gap: "6px", alignItems: "center" });
  const urlInput = el(doc, "input"); urlInput.type = "text"; urlInput.value = getWebClientBaseUrl(rt.win);
  urlInput.placeholder = "https://din-server.example/steam-webrtc-video/";
  urlInput.title = "Egen adress till din publicerade webbgäst. Standard är den inbyggda webbgästen – spara bara om du kör egen server.";
  setStyles(urlInput, { flex: "1 1 auto", minWidth: "0", boxSizing: "border-box", backgroundColor: "#101822", color: "#c7d5e0", border: "1px solid #3d6c8f", borderRadius: "3px", padding: "6px 8px", fontSize: "11px" });
  const saveUrlBtn = makeButton(doc, "Spara", "#3a3f46"); saveUrlBtn.style.padding = "5px 8px";
  urlRow.append(urlInput, saveUrlBtn);

  const actions = el(doc, "div"); setStyles(actions, { display: "flex", gap: "6px", flexWrap: "wrap" });
  const copyBtn = makeButton(doc, "Kopiera rumskod", "#3a3f46");
  const copyLinkBtn = makeButton(doc, "Kopiera webblänk", "#2a475e"); copyLinkBtn.style.border = "1px solid #3d6c8f";
  const urlToggleBtn = makeButton(doc, "Egen URL", "#3a3f46"); urlToggleBtn.title = "Visa/dölj adressfält för egen webbgäst (self-host).";
  actions.append(copyBtn, copyLinkBtn, urlToggleBtn);

  const search = el(doc, "input"); search.type = "text"; search.placeholder = "Sök vän...";
  setStyles(search, { width: "100%", boxSizing: "border-box", backgroundColor: "#101822", color: "#c7d5e0", border: "1px solid #3d6c8f", borderRadius: "3px", padding: "6px 8px", fontSize: "12px" });
  const list = el(doc, "div"); setStyles(list, { overflowY: "auto", display: "flex", flexDirection: "column", gap: "4px", minHeight: "40px", maxHeight: "170px", paddingRight: "2px" });
  const status = el(doc, "div"); setStyles(status, { fontSize: "10px", color: "#8f98a0", minHeight: "12px", whiteSpace: "pre-wrap" });
  // Clipboard confirmations auto-clear after 4s; errors stay until replaced.
  const popoverFlash = createNoticeAutoClear(
    (text) => { status.textContent = text; },
    (fn, ms) => rt.win.setTimeout(fn, ms),
    (id) => rt.win.clearTimeout(id)
  );
  rt.invitePopoverFlash = popoverFlash;

  urlToggleBtn.onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    const show = urlRow.style.display === "none";
    urlRow.style.display = show ? "flex" : "none";
    if (show) urlInput.focus();
  };
  saveUrlBtn.onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    const saved = setWebClientBaseUrl(rt.win, urlInput.value);
    urlInput.value = saved;
    status.style.color = "#8f98a0";
    popoverFlash.show("Webblänk sparad.", true);
  };
  copyBtn.onclick = async (e) => { e.preventDefault(); e.stopPropagation(); const ok = await copyText(rt.win, roomId); status.style.color = ok ? "#8f98a0" : "#e06c75"; popoverFlash.show(ok ? `Rumskod kopierad: ${roomId}` : "Kunde inte kopiera rumskod.", ok); };
  copyLinkBtn.onclick = async (e) => {
    e.preventDefault(); e.stopPropagation();
    // Copy-only: uses the saved URL when valid, otherwise the shipped default.
    // Never persists — that is what "Spara" (Egen URL) is for.
    const link = buildWebInviteUrl(roomId, urlInput.value);
    const ok = await copyText(rt.win, link);
    status.style.color = ok ? "#8f98a0" : "#e06c75";
    popoverFlash.show(ok ? `Webblänk kopierad:\n${link}` : "Kunde inte kopiera webblänk.", ok);
  };

  const render = (filter: string) => {
    list.replaceChildren();
    const names = getFriendsForInvite(rt.win).filter((n) => n.toLowerCase().includes(filter.toLowerCase()));
    if (names.length === 0) {
      const empty = el(doc, "div"); empty.textContent = "Inga vänner hittades. Öppna vänlistan eller använd Kopiera rumskod."; setStyles(empty, { fontSize: "11px", color: "#8f98a0", padding: "6px 2px" }); list.appendChild(empty); return;
    }
    for (const name of names) {
      const row = el(doc, "div"); setStyles(row, { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "4px 2px", borderBottom: "1px solid rgba(255,255,255,0.05)" });
      const label = el(doc, "div"); label.textContent = name; setStyles(label, { fontSize: "12px", color: "#dce6ee", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });
      const invite = makeButton(doc, rt.invitedFriends.has(name) ? "Bjud igen" : "Bjud in", "#2a475e"); invite.style.padding = "4px 8px";
      invite.onclick = async (e) => {
        e.preventDefault(); e.stopPropagation(); invite.disabled = true; popoverFlash.cancel(); status.style.color = "#8f98a0"; status.textContent = `Skickar inbjudan till ${name}...`;
        const ok = await sendInviteToFriend(name, roomId);
        invite.disabled = false;
        if (ok) { rt.invitedFriends.add(name); invite.textContent = "Bjud igen"; status.style.color = "#7ed957"; status.textContent = `Inbjudan skickad till ${name}.`; }
        else { status.style.color = "#e06c75"; status.textContent = `Kunde inte skicka till ${name}. Öppna chatten med vännen och försök igen.`; }
      };
      row.append(label, invite); list.appendChild(row);
    }
  };
  search.oninput = () => render(search.value);
  render("");
  pop.append(title, urlRow, actions, search, list, status);
  (anchor.closest("[data-sw-root]") as HTMLElement || rt.handle.root).appendChild(pop);
  rt.invitePopover = pop;
  rt.win.setTimeout(() => search.focus(), 0);
}

/**
 * Auto-cleans stale background call state so a new call/join is never blocked
 * by a dead room or a detached overlay. State is considered stale when the
 * overlay root is no longer connected to a live document or the underlying
 * room/peer was destroyed behind our back. Live state is left untouched.
 * Returns true when something was cleaned up.
 */
export function recoverStaleCallState(win: PopupWindow): boolean {
  const ctx = getWinContext(win);
  const hasCallState = !!ctx.callState;
  const hasOverlayCleanup = !!ctx.overlayCleanup;
  if (!hasCallState && !hasOverlayCleanup) return false;

  const root = ctx.overlayRoot ?? win.document.getElementById("steam-webrtc-overlay");
  const overlayConnected = !!root && root.isConnected === true;
  const peerAny = ctx.callState?.localPeer as unknown as { destroyed?: boolean } | null | undefined;
  // A live join has localPeer === null until joinRoom creates it, so only an
  // explicitly destroyed peer counts as a dead room here.
  const roomDestroyed = !!ctx.callState && !!peerAny && peerAny.destroyed === true;

  if (!isStaleCallState({ hasCallState, hasOverlayCleanup, overlayConnected, roomDestroyed })) return false;

  if (ctx.callState) {
    try { hangupCall(ctx.callState); } catch { /* ignore */ }
    ctx.callState = null;
  }
  const cleanup = ctx.overlayCleanup;
  ctx.overlayCleanup = null;
  ctx.overlayRoot = null;
  try { cleanup?.(); } catch { /* ignore */ }
  ctx.isJoining = false;
  setAllVideosamtalButtonsEnabled(true);
  return true;
}

export async function openCallOverlay(
  win: PopupWindow,
  roomId: string,
  options?: { mode?: "host-or-join" | "join" }
): Promise<void> {
  const mode = options?.mode ?? "host-or-join";
  const ctx = getWinContext(win);
  const doc = win.document;
  // Auto-clean stale background state (dead room / detached overlay) so a new
  // call or join always starts immediately instead of being blocked.
  recoverStaleCallState(win);
  const existing = doc.getElementById("steam-webrtc-overlay");
  if (ctx.callState || ctx.overlayCleanup || existing) {
    return;
  }
  setAllVideosamtalButtonsEnabled(false);

  const { handle, hangupBtn, inviteBtn, roomBadge, timerEl, header, controls, bodyEl, title, popoutBtn, minimizeBtn, micBtnMin, fullscreenBtn, voiceBtn, fitBtn, settingsBtn, settingsPop } = buildOverlay(doc, roomId);
  const noticeText = handle.noticeEl.querySelector("[data-sw-notice-text]") as HTMLDivElement | null;
  const setNotice = (msg: string | null) => {
    const text = (msg || "").trim();
    if (noticeText) noticeText.textContent = text;
    handle.noticeEl.style.display = text ? "flex" : "none";
  };
  (doc.body || doc.documentElement).appendChild(handle.root);
  ctx.overlayRoot = handle.root;

  const localDisplayName = getLocalSteamDisplayName(win);
  const rt: OverlayRuntime = {
    handle, win, roomId, tiles: new Map(), spotlightId: null, fullscreen: false, minimized: false, videoFit: "contain", statsTimer: null, callTimer: null, callStartedAt: Date.now(),
    menuCloser: null, miniChat: null, localDisplayName, selectedSpeakerId: "", audioMeters: new Map(), activeSpeakerPeerId: null,
    idleTimer: null, controlsVisible: true, keyHandler: null, fsHandler: null, webkitFsHandler: null, invitePopover: null, invitedFriends: new Set(), gridObserver: null, resizeHandler: null, deviceChangeHandler: null, statusFlash: null, invitePopoverFlash: null,
    settingsPopover: null, settingsCloser: null, settingsEscHandler: null,
    roomChat: null, openRoomChat: null, getState: null,
  };

  // Transient status notices (quality-request confirmations etc.) auto-clear
  // after TRANSIENT_NOTICE_MS; persistent ones stay until replaced or hangup.
  rt.statusFlash = createNoticeAutoClear(
    (text) => setNotice(text || null),
    (fn, ms) => rt.win.setTimeout(fn, ms),
    (id) => rt.win.clearTimeout(id)
  );

  ensureRoomChat(rt, doc);
  rt.openRoomChat = () => openRoomChat(rt);

  rt.menuCloser = (e: MouseEvent) => { const target = e.target as HTMLElement | null; if (!target || target.closest("[data-tile-id]") || target.closest("button,input,select")) return; closeAllMenus(rt); };
  doc.addEventListener("click", rt.menuCloser, true);
  setupSettingsPopover(rt, settingsBtn, settingsPop);

  const localCam = createTile(doc, tileId("local", "camera"), "local", "camera", `${localDisplayName} (du)`);
  rt.tiles.set(localCam.id, localCam);
  setupTileMenu(rt, localCam);
  layoutTiles(rt);

  // --- Standalone pop-out window ("Eget fönster") + minimizable docked bar ---
  let popoutWin: PopupWindow | null = null;
  let dockedStyleSnapshot = "";
  let miniChatWasOpen = false;
  let roomChatWasOpen = false;
  let popoutUnlock: (() => void) | null = null;
  let popoutDockHandler: (() => void) | null = null;
  /** Popup window bounds saved before entering pop-out fullscreen, restored on exit. */
  let popupFsBounds: { x: number; y: number; w: number; h: number } | null = null;

  const getPopoutPref = (): boolean => { try { return win.localStorage.getItem("steamwebrtc.popout") === "1"; } catch { return false; } };
  const setPopoutPref = (on: boolean): void => { try { if (on) win.localStorage.setItem("steamwebrtc.popout", "1"); else win.localStorage.removeItem("steamwebrtc.popout"); } catch { /* ignore */ } };

  const syncMicBtn = (): void => {
    // Mirror the toolbar mute button's icon + tooltip state.
    const muted = handle.muteBtn.getAttribute("data-muted") === "1";
    setIconButton(micBtnMin, muted ? "micOff" : "mic", muted ? "Mikrofon av – aktivera" : "Mikrofon på – tysta");
    micBtnMin.style.backgroundColor = handle.muteBtn.style.backgroundColor || "#2a475e";
  };

  // Keeps the local tile's muted-mic badge and camera-off placeholder in sync
  // with the local stream's track state.
  const syncLocalTileMediaState = (): void => {
    const rec = rt.tiles.get(tileId("local", "camera"));
    if (!rec) return;
    const audio = currentState?.localStream?.getAudioTracks() || [];
    const video = currentState?.localStream?.getVideoTracks() || [];
    const micOn = audio.some((t) => t.enabled && t.readyState === "live");
    const camOn = video.some((t) => t.enabled && t.readyState === "live");
    rec.micBadge.style.display = micOn ? "none" : "inline-flex";
    syncCameraOffPlaceholder(rt, rec, !camOn);
  };

  const setMinimized = (min: boolean): void => {
    if (rt.minimized === min) return;
    rt.minimized = min;
    if (min) {
      dockedStyleSnapshot = handle.root.getAttribute("style") || "";
      bodyEl.style.display = "none";
      if (rt.miniChat) { miniChatWasOpen = rt.miniChat.wrap.style.display === "flex"; rt.miniChat.wrap.style.display = "none"; }
      if (rt.roomChat) { roomChatWasOpen = rt.roomChat.wrap.style.display === "flex"; rt.roomChat.wrap.style.display = "none"; }
      title.style.display = "none";
      inviteBtn.style.display = "none";
      fullscreenBtn.style.display = "none";
      setIconButton(minimizeBtn, "expand", "Expandera");
      micBtnMin.style.display = "";
      syncMicBtn();
      resizer.setVisible(false);
      setStyles(handle.root, { width: "auto", height: "auto", maxHeight: "none" });
    } else {
      if (dockedStyleSnapshot) { handle.root.setAttribute("style", dockedStyleSnapshot); dockedStyleSnapshot = ""; }
      bodyEl.style.display = "flex";
      if (rt.miniChat) rt.miniChat.wrap.style.display = miniChatWasOpen ? "flex" : "none";
      if (rt.roomChat) rt.roomChat.wrap.style.display = roomChatWasOpen ? "flex" : "none";
      title.style.display = "";
      inviteBtn.style.display = "";
      fullscreenBtn.style.display = "";
      setIconButton(minimizeBtn, "minimize", "Minimera");
      micBtnMin.style.display = "none";
      resizer.setVisible(true);
    }
    layoutTiles(rt);
  };

  const doDockBack = (): void => {
    if (!popoutWin) return;
    const pw = popoutWin;
    popoutWin = null;
    if (popoutUnlock) { try { pw.document.removeEventListener("pointerdown", popoutUnlock, true); pw.document.removeEventListener("keydown", popoutUnlock, true); } catch { /* ignore */ } popoutUnlock = null; }
    if (popoutDockHandler) { try { pw.removeEventListener("beforeunload", popoutDockHandler); pw.removeEventListener("pagehide", popoutDockHandler); } catch { /* ignore */ } popoutDockHandler = null; }
    if (dockedStyleSnapshot) { handle.root.setAttribute("style", dockedStyleSnapshot); dockedStyleSnapshot = ""; }
    (doc.body || doc.documentElement).appendChild(handle.root);
    ctx.isPoppedOut = false;
    setHeaderAppRegion(header, false);
    rebindVideos(rt);
    rebindGridObserver(rt);
    setPopoutPref(false);
    popoutBtn.textContent = "Eget fönster";
    // Dock-only teardown: the room stays alive; only the popup window closes.
    try { pw.close(); } catch { /* ignore */ }
    layoutTiles(rt);
  };

  const openStandaloneWindow = (): Window | null => {
    // Steam's CEF can refuse window.open() from a chat popup (returns null) and
    // may reject the `popup=yes` token. Try the chat window first, then its
    // opener / SharedJSContext, with `about:blank` (same-origin, st-able).
    const candidates: Window[] = [];
    const seen = new Set<Window>();
    const add = (candidate: Window | null | undefined): void => {
      if (!candidate || seen.has(candidate)) return;
      seen.add(candidate); candidates.push(candidate);
    };
    try { add(win); } catch { /* ignore */ }
    try { add(win.opener as Window | null); } catch { /* ignore */ }
    try { add(win.parent); } catch { /* ignore */ }
    try { add(win.top); } catch { /* ignore */ }
    try { if (typeof window !== "undefined") add(window); } catch { /* ignore */ }

    const features = "width=980,height=700,resizable=yes,scrollbars=no,left=80,top=80";
    for (const context of candidates) {
      for (const url of ["about:blank", ""]) {
        let popup: Window | null = null;
        try { popup = context.open(url, "SteamWebRTCCall", features); } catch { popup = null; }
        if (!popup) continue;
        let accessibleDoc: Document | null = null;
        try { accessibleDoc = popup.document; } catch { accessibleDoc = null; }
        if (accessibleDoc) return popup;
        // A cross-origin/opaque popup was created but cannot be adopted.
        try { popup.close(); } catch { /* ignore */ }
      }
    }
    return null;
  };

  const doPopOut = (): boolean => {
    if (popoutWin) return true;
    // Leave DOM fullscreen in the main window first: the root element moves to
    // the popup document, and a stale fullscreenElement would fight the layout.
    try {
      const anyDoc = doc as Document & { fullscreenElement?: Element | null; webkitFullscreenElement?: Element | null; exitFullscreen?: () => Promise<void>; webkitExitFullscreen?: () => void };
      const fsEl = anyDoc.fullscreenElement || anyDoc.webkitFullscreenElement;
      if (fsEl && fsEl === handle.root) {
        try { void anyDoc.exitFullscreen?.(); } catch { /* ignore */ }
        try { anyDoc.webkitExitFullscreen?.(); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    const popup = openStandaloneWindow();
    if (!popup || !popup.document) return false;
    popoutWin = popup as PopupWindow;
    ctx.isPoppedOut = true;
    setHeaderAppRegion(header, true);
    if (rt.minimized) setMinimized(false);
    cloneStylesInto(popoutWin.document, win);
    dockedStyleSnapshot = handle.root.getAttribute("style") || "";
    setStyles(handle.root, { position: "fixed", inset: "0", left: "0", top: "0", right: "0", bottom: "0", width: "100vw", height: "100vh", maxHeight: "100vh", borderRadius: "0" });
    const popupBody = popoutWin.document.body || popoutWin.document.documentElement;
    popupBody.appendChild(handle.root);
    rebindVideos(rt);
    rebindGridObserver(rt);
    popoutUnlock = () => { for (const rec of rt.tiles.values()) { try { void rec.video.play().catch((): void => undefined); } catch { /* ignore */ } } };
    try { popoutWin.document.addEventListener("pointerdown", popoutUnlock, true); popoutWin.document.addEventListener("keydown", popoutUnlock, true); } catch { /* ignore */ }
    popoutDockHandler = () => { doDockBack(); };
    try { popoutWin.addEventListener("beforeunload", popoutDockHandler); popoutWin.addEventListener("pagehide", popoutDockHandler); } catch { /* ignore */ }
    setPopoutPref(true);
    popoutBtn.textContent = "Docka tillbaka";
    return true;
  };

  // While popped out, header drags move the OS popup window itself (see
  // makeDraggable), so only DOM-fullscreen blocks dragging.
  const dragBlocked = () => rt.fullscreen;
  const getPopupWin = (): PopupWindow | null => popoutWin;
  makeDraggable(win, handle.root, header, dragBlocked, getPopupWin);
  const resizer = makeResizable(win, handle.root, dragBlocked, () => { try { layoutTiles(rt); } catch { /* ignore */ } }, getPopupWin);

  // Self-healing watchdog: Steam's chat popups can detach the overlay root or
  // close the pop-out window behind our back. While docked, re-append the root
  // to the active Friends document and restore its layout; while popped out,
  // dock back as soon as the popup window is gone. Media/PeerJS are untouched.
  const watchdogTimer = win.setInterval(() => {
    try {
      if (ctx.isPoppedOut) {
        if (popoutWin && popoutWin.closed) doDockBack();
        return;
      }
      const rootEl = ctx.overlayRoot;
      if (!rootEl || rootEl.isConnected) return;
      const body = win.document.body || win.document.documentElement;
      if (!body) return;
      body.appendChild(rootEl);
      setStyles(rootEl, { position: "fixed", left: "auto", top: "auto", right: "20px", bottom: "20px", inset: "", width: "min(920px, calc(100vw - 40px))", height: "", maxHeight: "calc(100vh - 40px)", borderRadius: "6px", zIndex: "2147483000", display: "flex", visibility: "visible", opacity: "1" });
      rebindVideos(rt);
      rebindGridObserver(rt);
      layoutTiles(rt);
    } catch { /* ignore */ }
  }, 1000);

  popoutBtn.onclick = () => {
    if (popoutWin) { doDockBack(); return; }
    if (!doPopOut()) setNotice("Kunde inte öppna ett eget fönster (popup blockerat?).");
  };
  fitBtn.onclick = () => {
    rt.videoFit = rt.videoFit === "contain" ? "cover" : "contain";
    setIconButton(fitBtn, rt.videoFit === "contain" ? "fitContain" : "fitFill", rt.videoFit === "contain" ? "Anpassa" : "Fyll");
    layoutTiles(rt);
  };
  minimizeBtn.onclick = () => { setMinimized(!rt.minimized); };
  micBtnMin.onclick = () => { handle.muteBtn.click(); };

  // Persisted preference: open directly in a standalone window when possible.
  if (getPopoutPref()) doPopOut();

  roomBadge.onclick = async (e) => {
    e.preventDefault(); e.stopPropagation();
    const ok = await copyText(win, roomId);
    const prev = roomBadge.textContent;
    roomBadge.textContent = ok ? "Kopierad!" : "Kunde inte kopiera";
    roomBadge.style.color = ok ? "#7ed957" : "#e06c75";
    win.setTimeout(() => { roomBadge.textContent = prev || `Rum: ${roomId}`; roomBadge.style.color = "#66c0f4"; }, 1200);
  };

  const getFsElement = (): Element | null => {
    const anyDoc = doc as Document & { fullscreenElement?: Element | null; webkitFullscreenElement?: Element | null };
    return anyDoc.fullscreenElement || anyDoc.webkitFullscreenElement || null;
  };
  const applyWindowedStyles = () => {
    setStyles(handle.root, { position: "fixed", left: "", top: "", right: "20px", bottom: "20px", inset: "", width: "min(920px, calc(100vw - 40px))", height: "", maxHeight: "calc(100vh - 40px)", borderRadius: "6px", zIndex: "2147483000" });
  };
  const applyFullscreenStyles = (on: boolean) => {
    rt.fullscreen = on;
    minimizeBtn.style.display = on ? "none" : "";
    if (on) {
      setStyles(handle.root, { position: "fixed", inset: "0", left: "0", top: "0", right: "0", bottom: "0", width: "100vw", height: "100vh", maxHeight: "100vh", borderRadius: "0", zIndex: "999999" });
      setIconButton(handle.fullscreenBtn, "exitFullscreen", "Avsluta fullskärm");
    } else {
      applyWindowedStyles();
      setIconButton(handle.fullscreenBtn, "fullscreen", "Fullskärm");
    }
    layoutTiles(rt);
    resetIdleTimer(rt, header, controls);
  };
  const requestFs = async () => {
    const rootAny = handle.root as HTMLDivElement & { requestFullscreen?: () => Promise<void>; webkitRequestFullscreen?: () => void };
    try {
      if (rootAny.requestFullscreen) await rootAny.requestFullscreen();
      else if (rootAny.webkitRequestFullscreen) rootAny.webkitRequestFullscreen();
    } catch { /* ignore - CSS fallback still applies */ }
  };
  const exitFs = async () => {
    const anyDoc = doc as Document & { exitFullscreen?: () => Promise<void>; webkitExitFullscreen?: () => void };
    try {
      if (anyDoc.exitFullscreen) await anyDoc.exitFullscreen();
      else if (anyDoc.webkitExitFullscreen) anyDoc.webkitExitFullscreen();
    } catch { /* ignore */ }
  };
  const syncFullscreenState = () => {
    const fsEl = getFsElement();
    const on = !!fsEl && fsEl === handle.root;
    if (rt.fullscreen !== on) applyFullscreenStyles(on);
    else if (!on) { // ensure label/styles restored on ESC
      rt.fullscreen = false; applyWindowedStyles(); setIconButton(handle.fullscreenBtn, "fullscreen", "Fullskärm"); setControlsVisible(rt, true, header, controls); if (rt.idleTimer != null) { win.clearTimeout(rt.idleTimer); rt.idleTimer = null; } handle.root.style.cursor = ""; layoutTiles(rt); }
  };
  rt.fsHandler = () => syncFullscreenState();
  rt.webkitFsHandler = () => syncFullscreenState();
  doc.addEventListener("fullscreenchange", rt.fsHandler);
  doc.addEventListener("webkitfullscreenchange", rt.webkitFsHandler as EventListener);

  handle.fullscreenBtn.onclick = async () => {
    const pw = popoutWin;
    if (pw) {
      // Popped out: toggle fullscreen via OS window bounds. DOM exitFullscreen()
      // on a CEF popup can close the popup entirely, so we never use it here.
      if (rt.fullscreen) {
        const b = popupFsBounds;
        popupFsBounds = null;
        applyFullscreenStyles(false);
        if (b) { try { pw.moveTo(b.x, b.y); pw.resizeTo(b.w, b.h); } catch { /* ignore */ } }
        if (rt.idleTimer != null) { win.clearTimeout(rt.idleTimer); rt.idleTimer = null; }
        setControlsVisible(rt, true, header, controls);
        handle.root.style.cursor = "";
        layoutTiles(rt);
      } else {
        popupFsBounds = { x: pw.screenX, y: pw.screenY, w: pw.outerWidth, h: pw.outerHeight };
        applyFullscreenStyles(true);
        try {
          const sw = pw.screen?.width || pw.innerWidth || 1280;
          const sh = pw.screen?.height || pw.innerHeight || 720;
          pw.moveTo(0, 0);
          pw.resizeTo(sw, sh);
        } catch { /* ignore */ }
      }
      return;
    }
    const fsEl = getFsElement();
    if (rt.fullscreen || (fsEl && fsEl === handle.root)) {
      applyFullscreenStyles(false);
      await exitFs();
      // ensure restored even if browser didn't fire event
      applyFullscreenStyles(false);
      if (rt.idleTimer != null) { win.clearTimeout(rt.idleTimer); rt.idleTimer = null; }
      setControlsVisible(rt, true, header, controls); handle.root.style.cursor = "";
      return;
    }
    applyFullscreenStyles(true);
    await requestFs();
  };

  const onActivity = () => { resetIdleTimer(rt, header, controls); };
  handle.root.addEventListener("mousemove", onActivity);
  handle.root.addEventListener("mousedown", onActivity);
  handle.root.addEventListener("keydown", onActivity);
  handle.root.addEventListener("touchstart", onActivity, { passive: true });

  rebindGridObserver(rt);
  rt.resizeHandler = () => { try { layoutTiles(rt); } catch { /* ignore */ } };
  win.addEventListener("resize", rt.resizeHandler);

  inviteBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openInvitePopover(rt, handle.root, roomId); };

  let currentState: CallState | null = null;
  const getCurrentState = () => currentState;
  rt.getState = getCurrentState;

  const syncVoiceBtn = (): void => {
    const on = !!currentState?.voiceIsolationEnabled;
    setIconButton(voiceBtn, "voice", on
      ? "Röstisolering är på (brusreducering, högpass, närvarotopp och brusgrind)."
      : "Röstisolering är av – rå mikrofonsignal skickas.");
    voiceBtn.style.backgroundColor = on ? "#2a475e" : "#6b4f1d";
  };
  syncVoiceBtn();
  voiceBtn.onclick = async (e) => {
    e.preventDefault(); e.stopPropagation();
    if (!currentState) return;
    const target = !currentState.voiceIsolationEnabled;
    try {
      const active = await setVoiceIsolationEnabled(currentState, target, win);
      syncVoiceBtn();
      if (target && !active) setNotice("Röstisolering kunde inte aktiveras (Web Audio saknas i denna miljö). Rå mikrofon används.");
      else if (target) handle.statusEl.textContent = "Röstisolering aktiverad.";
      else handle.statusEl.textContent = "Röstisolering avstängd.";
      handle.statusEl.style.color = "#66c0f4";
    } catch (err) {
      const e2 = err as { name?: string; message?: string } | null;
      setNotice(`Röstisolering: ${e2?.name || "Error"}: ${e2?.message || String(err)}`);
    }
  };

  startStatsPolling(rt, getCurrentState);
  startCallTimer(rt, timerEl);

  const applySpeakerToAll = async () => {
    if (!rt.selectedSpeakerId) return;
    for (const t of rt.tiles.values()) {
      if (t.peerId === "local") continue;
      await applySinkId(t.video, rt.selectedSpeakerId);
    }
  };

  const cleanupOverlayUi = () => {
    if (popoutWin) { const pw = popoutWin; popoutWin = null; try { pw.close(); } catch { /* ignore */ } }
    dockedStyleSnapshot = "";
    rt.minimized = false;
    try { stopStatsPolling(rt); } catch { /* ignore */ }
    try { stopCallTimer(rt); } catch { /* ignore */ }
    try { win.clearInterval(watchdogTimer); } catch { /* ignore */ }
    if (rt.idleTimer != null) { win.clearTimeout(rt.idleTimer); rt.idleTimer = null; }
    rt.statusFlash?.cancel(); rt.statusFlash = null;
    if (rt.fsHandler) doc.removeEventListener("fullscreenchange", rt.fsHandler);
    if (rt.webkitFsHandler) doc.removeEventListener("webkitfullscreenchange", rt.webkitFsHandler as EventListener);
    if (rt.menuCloser) doc.removeEventListener("click", rt.menuCloser, true);
    if (rt.keyHandler) doc.removeEventListener("keydown", rt.keyHandler, true);
    if (rt.settingsCloser) doc.removeEventListener("click", rt.settingsCloser, true);
    if (rt.settingsEscHandler) doc.removeEventListener("keydown", rt.settingsEscHandler, true);
    rt.settingsCloser = null;
    rt.settingsEscHandler = null;
    rt.settingsPopover = null;
    handle.root.removeEventListener("mousemove", onActivity);
    handle.root.removeEventListener("mousedown", onActivity);
    handle.root.removeEventListener("keydown", onActivity);
    try { rt.gridObserver?.disconnect(); } catch { /* ignore */ }
    rt.gridObserver = null;
    if (rt.resizeHandler) { try { win.removeEventListener("resize", rt.resizeHandler); } catch { /* ignore */ } rt.resizeHandler = null; }
    if (rt.deviceChangeHandler) {
      try { (win.navigator as Navigator & { mediaDevices?: MediaDevices }).mediaDevices?.removeEventListener?.("devicechange", rt.deviceChangeHandler); } catch { /* ignore */ }
      rt.deviceChangeHandler = null;
    }
    closeInvitePopover(rt);
    stopAllAudioMeters(rt);
    for (const t of rt.tiles.values()) { try { t.video.pause(); } catch { /* ignore */ } try { t.video.srcObject = null; } catch { /* ignore */ } }
    rt.tiles.clear();
    const anyDoc = doc as Document & { fullscreenElement?: Element | null; webkitFullscreenElement?: Element | null; exitFullscreen?: () => Promise<void>; webkitExitFullscreen?: () => void };
    const fsEl = anyDoc.fullscreenElement || anyDoc.webkitFullscreenElement;
    if (fsEl && fsEl === handle.root) { try { void anyDoc.exitFullscreen?.(); } catch { /* ignore */ } try { anyDoc.webkitExitFullscreen?.(); } catch { /* ignore */ } }
    try { handle.root.style.cursor = ""; } catch { /* ignore */ }
    ctx.overlayCleanup = null;
    ctx.overlayRoot = null;
    ctx.isPoppedOut = false;
    popupFsBounds = null;
    try { handle.destroy(); } catch { /* ignore */ }
    setAllVideosamtalButtonsEnabled(true);
  };
  ctx.overlayCleanup = cleanupOverlayUi;

  const closeCallUi = () => { ctx.callState = null; cleanupOverlayUi(); };
  hangupBtn.onclick = () => { try { if (currentState) hangupCall(currentState); } finally { closeCallUi(); } };

  const removeRemoteTilesForPeer = (peerId: string) => {
    for (const kind of ["camera", "screen"] as TileKind[]) {
      const id = tileId(peerId, kind); const rec = rt.tiles.get(id); if (!rec) continue;
      try { rec.video.pause(); } catch { /* ignore */ } try { rec.video.srcObject = null; } catch { /* ignore */ } rec.tile.remove(); rt.tiles.delete(id); if (rt.spotlightId === id) rt.spotlightId = null;
    }
  };
  const ensureRemoteTile = (peerId: string, kind: TileKind, displayName: string): TileRecord => {
    const id = tileId(peerId, kind); const existingTile = rt.tiles.get(id);
    const name = displayName + (kind === "screen" ? " (skärm)" : "");
    const participant = currentState?.participants.get(peerId);
    const isGuest = participant?.isGuest === true;
    if (existingTile) { existingTile.displayName = name; existingTile.nameBadge.textContent = name; existingTile.isGuest = isGuest; setupTileMenu(rt, existingTile); return existingTile; }
    const rec = createTile(doc, id, peerId, kind, name, isGuest);
    rec.placeholder.textContent = kind === "screen" ? "Väntar på skärm..." : "Väntar på video...";
    setupTileMenu(rt, rec);
    rt.tiles.set(id, rec); layoutTiles(rt); return rec;
  };

  const knownRemotePeers = new Set<string>();
  const markPeerSeen = (peerId: string) => {
    if (!peerId || knownRemotePeers.has(peerId)) return false;
    knownRemotePeers.add(peerId); return true;
  };
  const markPeerLeft = (peerId: string) => { knownRemotePeers.delete(peerId); };

  try {
    currentState = await joinRoom({
      roomId, win, displayName: localDisplayName, mode,
      onStateCreated: (state) => { currentState = state; ctx.callState = state; },
      onEvent: (ev) => {
        if (ev.type === "status") {
          handle.statusEl.textContent = ev.message; handle.statusEl.style.color = ev.isError ? "#e06c75" : "#66c0f4";
          const countNow = 1 + (currentState?.participants.size || 0);
          if (!ev.isError && !ev.message.includes("Väntar på")) { /* keep message */ }
          if (!ev.isError && (ev.message.includes("Ansluten") || ev.message.includes("I rum"))) { handle.statusEl.textContent = countNow > 1 ? `Ansluten (${countNow} deltagare)` : ev.message; }
        } else if (ev.type === "media-note") {
          setNotice(ev.message);
        } else if (ev.type === "chat-message") {
          const localPeerId = currentState?.localPeer?.id || null;
          appendChatRow(rt, ev.message, localPeerId);
          const chat = rt.roomChat;
          if (chat && chat.wrap.style.display !== "flex" && ev.message.senderId !== localPeerId) {
            chat.unread += 1; updateChatBadge(chat);
          }
        } else if (ev.type === "local-stream") {
          const rec = rt.tiles.get(tileId("local", "camera")); if (rec) attachStreamToVideo(win, rec, ev.stream, true, rt.selectedSpeakerId);
          ensureAudioMeter(rt, "local", ev.stream);
          syncLocalTileMediaState();
        } else if (ev.type === "local-screen") {
          const id = tileId("local", "screen"); const existingTile = rt.tiles.get(id);
          if (ev.stream) {
            const rec = existingTile || createTile(doc, id, "local", "screen", `${localDisplayName} (din skärm)`);
            if (!existingTile) { setupTileMenu(rt, rec); rt.tiles.set(id, rec); }
            attachStreamToVideo(win, rec, ev.stream, true, rt.selectedSpeakerId); rt.spotlightId = rec.id; layoutTiles(rt);
            setIconButton(handle.screenBtn, "screen", "Sluta dela skärm"); handle.screenBtn.style.backgroundColor = "#6b4f1d";
          } else {
            if (existingTile) { try { existingTile.video.pause(); } catch { /* ignore */ } try { existingTile.video.srcObject = null; } catch { /* ignore */ } existingTile.tile.remove(); rt.tiles.delete(id); if (rt.spotlightId === id) rt.spotlightId = null; layoutTiles(rt); }
            setIconButton(handle.screenBtn, "screen", "Dela skärm"); handle.screenBtn.style.backgroundColor = "#2a475e";
          }
        } else if (ev.type === "remote-stream") {
          const state = currentState; const p = state?.participants.get(ev.peerId);
          const displayName = p?.displayName || `Användare ${ev.peerId.slice(0, 4)}`;
          if (ev.kind === "screen") {
            const id = tileId(ev.peerId, "screen"); const existingTile = rt.tiles.get(id);
            if (ev.stream) { const rec = ensureRemoteTile(ev.peerId, "screen", displayName); attachStreamToVideo(win, rec, ev.stream, false, rt.selectedSpeakerId); rt.spotlightId = rec.id; layoutTiles(rt); }
            else if (existingTile) { try { existingTile.video.pause(); } catch { /* ignore */ } try { existingTile.video.srcObject = null; } catch { /* ignore */ } existingTile.tile.remove(); rt.tiles.delete(id); if (rt.spotlightId === id) rt.spotlightId = null; layoutTiles(rt); }
            return;
          }
          const rec = ensureRemoteTile(ev.peerId, "camera", displayName);
          if (ev.stream) { attachStreamToVideo(win, rec, ev.stream, false, rt.selectedSpeakerId); ensureAudioMeter(rt, ev.peerId, ev.stream); }
          else { ensureAudioMeter(rt, ev.peerId, null); }
          if (markPeerSeen(ev.peerId)) playCallChime(win, "join");
        } else if (ev.type === "remote-left") {
          if (knownRemotePeers.has(ev.peerId)) playCallChime(win, "leave");
          markPeerLeft(ev.peerId);
          ensureAudioMeter(rt, ev.peerId, null);
          removeRemoteTilesForPeer(ev.peerId); layoutTiles(rt);
          const count2 = 1 + (currentState?.participants.size || 0);
          handle.statusEl.textContent = count2 > 1 ? `Ansluten (${count2} deltagare)` : `I rum ${roomId}. Väntar på deltagare...`;
          handle.statusEl.style.color = "#66c0f4";
        } else if (ev.type === "participants-changed") {
          const state = currentState;
          if (state) {
            for (const [peerId, p] of state.participants.entries()) {
              // Every connected peer gets a camera tile immediately, even when
              // their camera is off (avatar + "Kamera av" placeholder).
              if (!rt.tiles.has(tileId(peerId, "camera"))) ensureRemoteTile(peerId, "camera", p.displayName);
              for (const kind of ["camera", "screen"] as TileKind[]) {
                const rec = rt.tiles.get(tileId(peerId, kind));
                if (rec) {
                  rec.displayName = p.displayName + (kind === "screen" ? " (skärm)" : "");
                  rec.nameBadge.textContent = rec.displayName;
                  if (rec.isGuest !== p.isGuest) { rec.isGuest = p.isGuest; setupTileMenu(rt, rec); }
                  // Muted-mic badge + camera-off placeholder from the peer's
                  // media-state report.
                  rec.micBadge.style.display = p.audioMuted ? "inline-flex" : "none";
                  if (kind === "camera") syncCameraOffPlaceholder(rt, rec, p.videoMuted === true);
                }
              }
            }
          }
          const count = 1 + (state?.participants.size || 0);
          handle.statusEl.textContent = count > 1 ? `Ansluten (${count} deltagare)` : `I rum ${roomId}. Väntar på deltagare...`;
          handle.statusEl.style.color = "#66c0f4";
          layoutTiles(rt);
        } else if (ev.type === "closed") {
          closeCallUi();
        }
      },
    });

    // Make local meter available once local stream exists
    if (currentState?.localStream) ensureAudioMeter(rt, "local", currentState.localStream);
    syncLocalTileMediaState();
    syncVoiceBtn();

    // Active speaker poll
    const speakerTimer = win.setInterval(() => updateActiveSpeaker(rt), 250);
    const oldCleanup = ctx.overlayCleanup;
    ctx.overlayCleanup = () => { win.clearInterval(speakerTimer); oldCleanup?.(); };

    handle.muteBtn.onclick = async () => {
      if (!currentState) return;
      try {
        let tracks = currentState.localStream?.getAudioTracks() || [];
        if (tracks.length === 0) {
          await replaceAudioTrackByDevice(currentState, handle.micSelect.value || "", win);
          tracks = currentState.localStream?.getAudioTracks() || [];
        }
        if (tracks.length === 0) { setNotice("Ingen mikrofon hittades."); return; }
        const enabled = !tracks[0].enabled; for (const t of tracks) t.enabled = enabled;
        handle.muteBtn.setAttribute("data-muted", enabled ? "0" : "1");
        setIconButton(handle.muteBtn, enabled ? "mic" : "micOff", enabled ? "Mikrofon: PÅ" : "Mikrofon: AV");
        handle.muteBtn.style.backgroundColor = enabled ? "#2a475e" : "#6b4f1d";
        syncMicBtn();
        publishLocalMediaState(currentState);
        syncLocalTileMediaState();
        if (currentState.localStream) ensureAudioMeter(rt, "local", currentState.localStream);
      } catch (err) {
        const e = err as { name?: string; message?: string } | null;
        setNotice(`Mikrofonfel: ${e?.name || "Error"}: ${e?.message || String(err)}`);
      }
    };
    handle.cameraBtn.onclick = async () => {
      if (!currentState) return;
      try {
        let tracks = currentState.localStream?.getVideoTracks() || [];
        if (tracks.length === 0) {
          await replaceVideoTrackByDevice(currentState, handle.camSelect.value || "", win);
          tracks = currentState.localStream?.getVideoTracks() || [];
        }
        if (tracks.length === 0) { setNotice("Ingen kamera hittades."); return; }
        const enabled = !tracks[0].enabled; for (const t of tracks) t.enabled = enabled;
        setIconButton(handle.cameraBtn, enabled ? "video" : "videoOff", enabled ? "Kamera: PÅ" : "Kamera: AV");
        handle.cameraBtn.style.backgroundColor = enabled ? "#2a475e" : "#6b4f1d";
        const localRec = rt.tiles.get(tileId("local", "camera")); if (localRec && currentState.localStream) attachStreamToVideo(win, localRec, currentState.localStream, true, rt.selectedSpeakerId);
        publishLocalMediaState(currentState);
        syncLocalTileMediaState();
      } catch (err) {
        const e = err as { name?: string; message?: string } | null;
        setNotice(`Kamerafel: ${e?.name || "Error"}: ${e?.message || String(err)}`);
      }
    };

    handle.screenBtn.onclick = async () => {
      if (!currentState) return; handle.screenBtn.disabled = true;
      try {
        if (currentState.screenStream) {
          await stopScreenShare(currentState);
        } else {
          await startScreenShare(currentState, win);
        }
      } catch (err) {
        console.error("[SteamWebRTC] Skärmdelning misslyckades:", err);
        const e = err as { name?: string; message?: string } | null;
        const name = e?.name || "Error";
        const message = e?.message || String(err);
        // Single dismissible banner: the notice box only (not the status line).
        setNotice(`Skärmdelning: ${name}: ${message}`);
      } finally { handle.screenBtn.disabled = false; }
    };

    const refreshDevices = async () => {
      const { mics, cams, speakers } = await enumerateMediaDevices(win);
      const fill = (sel: HTMLSelectElement, list: MediaDeviceInfo[], empty: string, withDefault: boolean) => {
        const prev = sel.value; sel.replaceChildren();
        if (withDefault) { const d0 = doc.createElement("option"); d0.value = ""; d0.textContent = empty; sel.appendChild(d0); }
        if (list.length === 0 && !withDefault) { const o = doc.createElement("option"); o.value = ""; o.textContent = empty; sel.appendChild(o); return; }
        const seen = new Map<string, number>();
        for (const d of list) {
          const base = (d.label || "").trim() || (d.kind === "audioinput" ? "Mikrofon" : d.kind === "videoinput" ? "Kamera" : "Högtalare");
          const n = (seen.get(base) || 0) + 1; seen.set(base, n);
          const o = doc.createElement("option"); o.value = d.deviceId; o.textContent = n > 1 ? `${base} #${n}` : base; sel.appendChild(o);
        }
        if (prev && Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
      };
      fill(handle.micSelect, mics, "Standardmikrofon", true);
      fill(handle.camSelect, cams, "Standardkamera", true);
      const hasSink = typeof (win.HTMLMediaElement?.prototype as unknown as { setSinkId?: unknown })?.setSinkId === "function";
      if (hasSink) fill(handle.speakerSelect, speakers, "Systemstandard", true);
      else { handle.speakerSelect.replaceChildren(); const o = doc.createElement("option"); o.value = ""; o.textContent = "Systemstandard (stöds ej)"; handle.speakerSelect.appendChild(o); handle.speakerSelect.disabled = true; }
      if (!rt.selectedSpeakerId && handle.speakerSelect.value) rt.selectedSpeakerId = handle.speakerSelect.value;
    };
    await refreshDevices();
    const navMedia = (win.navigator as Navigator & { mediaDevices?: { addEventListener?: (t: string, cb: () => void) => void } }).mediaDevices;
    navMedia?.addEventListener?.("devicechange", rt.deviceChangeHandler = () => { void refreshDevices(); });

    handle.micSelect.onchange = async () => {
      if (!currentState || !handle.micSelect.value) return;
      try { await replaceAudioTrackByDevice(currentState, handle.micSelect.value, win); rt.statusFlash?.show(`Mikrofon bytt (${handle.micSelect.selectedOptions[0]?.textContent || "ok"}).`, true); if (currentState.localStream) ensureAudioMeter(rt, "local", currentState.localStream); }
      catch (err) { const e = err as { name?: string; message?: string } | null; setNotice(`Kunde inte byta mikrofon: ${e?.name || "Error"}: ${e?.message || String(err)}`); }
    };
    handle.camSelect.onchange = async (e?: Event) => {
      if (e?.isTrusted) (win as PopupWindow & { __swCamAutoSwitched?: boolean }).__swCamAutoSwitched = false;
      if (!currentState || !handle.camSelect.value) return;
      try {
        await replaceVideoTrackByDevice(currentState, handle.camSelect.value, win);
        const localRec = rt.tiles.get(tileId("local", "camera")); if (localRec && currentState.localStream) attachStreamToVideo(win, localRec, currentState.localStream, true, rt.selectedSpeakerId);
        rt.statusFlash?.show(`Kamera bytt (${handle.camSelect.selectedOptions[0]?.textContent || "ok"}).`, true);
      } catch (err) { const e = err as { name?: string; message?: string } | null; setNotice(`Kunde inte byta kamera: ${e?.name || "Error"}: ${e?.message || String(err)}`); }
    };
    handle.speakerSelect.onchange = async () => {
      rt.selectedSpeakerId = handle.speakerSelect.value;
      await applySpeakerToAll();
      rt.statusFlash?.show(rt.selectedSpeakerId ? `Högtalare bytt (${handle.speakerSelect.selectedOptions[0]?.textContent || "ok"}).` : "Högtalare: systemstandard.", true);
    };

    const fillQualitySelect = (sel: HTMLSelectElement, presets: readonly QualityPreset[]) => {
      const prev = sel.value; sel.replaceChildren();
      for (const p of presets) {
        const o = doc.createElement("option");
        o.value = p.id;
        o.textContent = p.label;
        sel.appendChild(o);
      }
      if (prev && presets.some((p) => p.id === prev)) sel.value = prev;
    };
    fillQualitySelect(handle.camQualitySel, CAMERA_QUALITY_PRESETS);
    fillQualitySelect(handle.screenQualitySel, SCREEN_QUALITY_PRESETS);
    handle.camQualitySel.onchange = () => {
      if (!currentState) return;
      const preset = CAMERA_QUALITY_PRESETS.find((p) => p.id === handle.camQualitySel.value);
      if (preset) void setOutgoingCameraQuality(currentState, preset);
    };
    handle.screenQualitySel.onchange = () => {
      if (!currentState) return;
      const preset = SCREEN_QUALITY_PRESETS.find((p) => p.id === handle.screenQualitySel.value);
      if (preset) void setOutgoingScreenQuality(currentState, preset);
    };

    rt.keyHandler = (e: KeyboardEvent) => {
      if (!ctx.callState && !ctx.overlayCleanup) return;
      if (e.defaultPrevented) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isTextEntryTarget(e.target, doc)) return;
      const key = e.key.toLowerCase();
      if (rt.minimized && key !== "m") return;
      if (key === "m") { e.preventDefault(); handle.muteBtn.click(); }
      else if (key === "v") { e.preventDefault(); handle.cameraBtn.click(); }
      else if (key === "f") { e.preventDefault(); handle.fullscreenBtn.click(); }
    };
    doc.addEventListener("keydown", rt.keyHandler, true);

  } catch (err) {
    console.error("[SteamWebRTC] Kunde inte starta samtal:", err);
    const e = err as { name?: string; message?: string } | null;
    const msg = e?.message || String(err);
    // If we failed to join (dead room), clean up and propagate so caller can mark invite ended.
    try { if (currentState) hangupCall(currentState); } catch { /* ignore */ }
    ctx.callState = null;
    cleanupOverlayUi();
    if (mode === "join" || /avslutat|hittades inte|timeout/i.test(msg)) {
      throw err instanceof Error ? err : new Error(msg);
    }
    // For host/start failures, show a minimal closed state message by recreating nothing; caller already has button.
    throw err instanceof Error ? err : new Error(msg);
  }
}

export function closeCallOverlay(win: PopupWindow): void {
  const ctx = getWinContext(win);
  try {
    if (ctx.callState) { hangupCall(ctx.callState); ctx.callState = null; }
  } finally {
    if (ctx.overlayCleanup) { ctx.overlayCleanup(); }
    else {
      const existing = win.document.getElementById("steam-webrtc-overlay");
      if (existing) existing.remove();
      setAllVideosamtalButtonsEnabled(true);
    }
    ctx.overlayCleanup = null;
    ctx.callState = null;
    ctx.isJoining = false;
  }
}
