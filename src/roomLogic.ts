export const INVITE_PREFIX = "[SteamWebRTC]";
export const PEER_ID_PREFIX = "steamwebrtc-room-";
/**
 * Default deployed web-guest client (GitHub Pages). Used as a fallback when the
 * user has not saved a custom base URL (steamwebrtc.webInviteBaseUrl in
 * localStorage); self-hosters can override it in the invite dialog.
 */
export const DEFAULT_WEB_CLIENT_BASE_URL = "https://wiktorzzonare-boop.github.io/steam-webrtc-video/";

export const ROOM_ID_BYTES = 8; // 64 bits of entropy -> 16 hex chars

export function createRoomId(randomBytes?: Uint8Array): string {
  const bytes = randomBytes ?? (() => {
    const c = (globalThis as unknown as { crypto?: Crypto }).crypto;
    if (c?.getRandomValues) {
      const b = new Uint8Array(ROOM_ID_BYTES);
      c.getRandomValues(b);
      return b;
    }
    const b = new Uint8Array(ROOM_ID_BYTES);
    for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
    return b;
  })();
  return Array.from(bytes.slice(0, ROOM_ID_BYTES), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function isValidRoomId(roomId: string): boolean {
  return typeof roomId === "string" && /^[a-zA-Z0-9_-]{6,64}$/.test(roomId);
}

export function extractInviteRoomId(text: string): string | null {
  if (typeof text !== "string" || !text) return null;
  // Invite messages: "[SteamWebRTC] Videosamtal (Rum: <id>) | ..." (new and legacy formats).
  const match = text.match(/\(Rum:\s*([a-zA-Z0-9_-]{6,64})\)/);
  if (match && isValidRoomId(match[1])) return match[1];
  // Query params: ?room=<id> or ?r=<id> (backwards compatible).
  const urlMatch = text.match(/[?&](?:r|room)=([a-zA-Z0-9_-]{6,64})(?![a-zA-Z0-9_-])/);
  if (urlMatch && isValidRoomId(urlMatch[1])) return urlMatch[1];
  // Hash formats: /#<id> or #<id> (primary format).
  const hashMatch = text.match(/#\/?([a-zA-Z0-9_-]{6,64})(?![a-zA-Z0-9_-])/);
  if (hashMatch && isValidRoomId(hashMatch[1])) return hashMatch[1];
  return null;
}

export function normalizeWebClientBaseUrl(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  let normalized = trimmed;
  try {
    const u = new URL(trimmed);
    const isLocalhost = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    // Require HTTPS in production; allow plain HTTP only for local development.
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocalhost)) return "";
    normalized = u.toString();
  } catch {
    return "";
  }
  return normalized;
}

export function buildInviteMessage(roomId: string, baseUrl: string): string {
  const cleanBaseUrl = normalizeWebClientBaseUrl(baseUrl).replace(/\/+$/, "");
  if (!cleanBaseUrl) return `${INVITE_PREFIX} Videosamtal (Rum: ${roomId})`;
  return `${INVITE_PREFIX} Videosamtal (Rum: ${roomId}) | ${cleanBaseUrl}/#${roomId}`;
}

/**
 * Resolves the web-guest base URL to use for invite links: the user's saved
 * value when valid, otherwise the shipped default (GitHub Pages). Never empty.
 */
export function resolveWebClientBaseUrl(savedBaseUrl?: string | null): string {
  const normalized = normalizeWebClientBaseUrl(savedBaseUrl || "");
  return normalized || DEFAULT_WEB_CLIENT_BASE_URL;
}

/** Full join URL for a room: `<base>/#<roomId>` using the resolved base URL. */
export function buildWebInviteUrl(roomId: string, savedBaseUrl?: string | null): string {
  const clean = resolveWebClientBaseUrl(savedBaseUrl).replace(/\/+$/, "");
  return `${clean}/#${roomId}`;
}

export function isInviteExpired(ageMs: number | null, previousDay: boolean, maxAgeMs = 15 * 60 * 1000): boolean {
  if (previousDay) return true;
  if (ageMs == null) return false;
  return ageMs > maxAgeMs;
}

/**
 * Errors where Chromium may have opened the portal picker but failed after
 * the user dismissed it (Wayland + PipeWire). These are safe to retry through
 * the legacy desktop-capture getUserMedia path. NotAllowedError is deliberately
 * excluded: it means the user cancelled and must never trigger a second prompt.
 */
export function isDesktopCaptureFallbackError(errorName: string | null | undefined): boolean {
  return errorName === "NotReadableError" || errorName === "AbortError" || errorName === "OverconstrainedError";
}

export interface ParticipantLike { peerId: string; displayName?: string }

export function computeParticipantList(localPeerId: string | null, localDisplayName: string, participants: ParticipantLike[]): ParticipantLike[] {
  const list: ParticipantLike[] = [];
  if (localPeerId) list.push({ peerId: localPeerId, displayName: localDisplayName });
  for (const p of participants) if (p.peerId) list.push({ peerId: p.peerId, displayName: p.displayName || p.peerId });
  const seen = new Set<string>();
  return list.filter((p) => {
    if (seen.has(p.peerId)) return false;
    seen.add(p.peerId);
    return true;
  });
}

export function getKnownPeerIdsPure(localPeerId: string | null, participantIds: string[], roomId: string): string[] {
  const ids = new Set<string>();
  if (localPeerId) ids.add(localPeerId);
  for (const id of participantIds) if (id) ids.add(id);
  ids.delete(`${PEER_ID_PREFIX}${roomId}`);
  return Array.from(ids).sort();
}

export function shouldTakeOverCoordinatorPure(params: {
  isCoordinator: boolean;
  hasCoordinatorPeer: boolean;
  intentionalHangup: boolean;
  localPeerId: string | null;
  participantIds: string[];
  roomId: string;
}): boolean {
  if (params.isCoordinator || params.hasCoordinatorPeer || params.intentionalHangup) return false;
  if (!params.localPeerId) return false;
  const ids = getKnownPeerIdsPure(params.localPeerId, params.participantIds, params.roomId);
  const others = ids.filter((id) => id !== params.localPeerId);
  if (others.length === 0) return false;
  return ids[0] === params.localPeerId;
}

export const OVERLAY_MIN_WIDTH = 360;
export const OVERLAY_MIN_HEIGHT = 260;

export interface OverlayGeometry { left: number; top: number; width: number; height: number }
export interface ViewportSize { width: number; height: number }

/**
 * Clamps overlay geometry so it stays fully inside the viewport and never
 * shrinks below the minimum usable size. Non-finite inputs fall back to the
 * minimums so a bad measurement can never push the overlay off-screen.
 */
export function clampOverlayGeometry(geom: OverlayGeometry, viewport: ViewportSize): OverlayGeometry {
  const vw = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 0;
  const vh = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 0;
  const width = Math.max(OVERLAY_MIN_WIDTH, Number.isFinite(geom.width) ? geom.width : OVERLAY_MIN_WIDTH);
  const height = Math.max(OVERLAY_MIN_HEIGHT, Number.isFinite(geom.height) ? geom.height : OVERLAY_MIN_HEIGHT);
  const clampedWidth = vw > 0 ? Math.min(width, vw) : width;
  const clampedHeight = vh > 0 ? Math.min(height, vh) : height;
  const maxLeft = Math.max(0, vw - clampedWidth);
  const maxTop = Math.max(0, vh - clampedHeight);
  const left = Math.min(maxLeft, Math.max(0, Number.isFinite(geom.left) ? geom.left : 0));
  const top = Math.min(maxTop, Math.max(0, Number.isFinite(geom.top) ? geom.top : 0));
  return { left, top, width: clampedWidth, height: clampedHeight };
}

export type ResizeMode = "e" | "s" | "w" | "n" | "se" | "sw" | "ne" | "nw";

/**
 * Computes the target screen position of a popped-out OS window while the user
 * drags its header. The window starts at (startScreenX, startScreenY) when the
 * pointer is at (startClientX, startClientY); every pointer delta translates the
 * window 1:1, so the window follows the cursor regardless of WM clamping.
 */
export function computePopupMove(
  startScreenX: number,
  startScreenY: number,
  startClientX: number,
  startClientY: number,
  clientX: number,
  clientY: number
): { screenX: number; screenY: number } {
  const sx = Number.isFinite(startScreenX) ? startScreenX : 0;
  const sy = Number.isFinite(startScreenY) ? startScreenY : 0;
  const dx = Number.isFinite(clientX) ? clientX - startClientX : 0;
  const dy = Number.isFinite(clientY) ? clientY - startClientY : 0;
  return { screenX: sx + dx, screenY: sy + dy };
}

/**
 * Computes the new outer geometry of a popped-out OS window for a resize drag.
 * `start` is the window geometry at mousedown; dx/dy are pointer deltas since
 * then. West/north edges anchor the opposite edge (the window grows away from
 * the fixed edge) and the result never shrinks below the overlay minimums.
 */
export function computePopupResize(start: OverlayGeometry, mode: ResizeMode, dx: number, dy: number): OverlayGeometry {
  const safeDx = Number.isFinite(dx) ? dx : 0;
  const safeDy = Number.isFinite(dy) ? dy : 0;
  const startWidth = Number.isFinite(start.width) ? start.width : OVERLAY_MIN_WIDTH;
  const startHeight = Number.isFinite(start.height) ? start.height : OVERLAY_MIN_HEIGHT;
  const startLeft = Number.isFinite(start.left) ? start.left : 0;
  const startTop = Number.isFinite(start.top) ? start.top : 0;

  let left = startLeft;
  let top = startTop;
  let width = startWidth;
  let height = startHeight;

  if (mode === "e" || mode === "se" || mode === "ne") width = startWidth + safeDx;
  if (mode === "w" || mode === "sw" || mode === "nw") { left = startLeft + safeDx; width = startWidth - safeDx; }
  if (mode === "s" || mode === "se" || mode === "sw") height = startHeight + safeDy;
  if (mode === "n" || mode === "ne" || mode === "nw") { top = startTop + safeDy; height = startHeight - safeDy; }

  if (width < OVERLAY_MIN_WIDTH) {
    // Keep the edge opposite the dragged one fixed while clamping the size.
    if (mode === "w" || mode === "sw" || mode === "nw") left = startLeft + startWidth - OVERLAY_MIN_WIDTH;
    width = OVERLAY_MIN_WIDTH;
  }
  if (height < OVERLAY_MIN_HEIGHT) {
    if (mode === "n" || mode === "ne" || mode === "nw") top = startTop + startHeight - OVERLAY_MIN_HEIGHT;
    height = OVERLAY_MIN_HEIGHT;
  }
  return { left, top, width, height };
}

export interface CallLivenessInfo {
  hasCallState: boolean;
  hasOverlayCleanup: boolean;
  /** True when the overlay root element is attached to a live document. */
  overlayConnected: boolean;
  /** True when the underlying room/peer was destroyed behind our back. */
  roomDestroyed: boolean;
}

/**
 * True when background call state exists but the UI is gone or the room is
 * dead — i.e. the state is stale and must be auto-cleaned so a new call can
 * start immediately. Live state (connected overlay, room intact) is never stale.
 */
export function isStaleCallState(info: CallLivenessInfo): boolean {
  if (!info.hasCallState && !info.hasOverlayCleanup) return false;
  if (info.roomDestroyed) return true;
  return !info.overlayConnected;
}

export interface GridLayout { columns: number; rows: number }
export function computeGridLayout(count: number, width: number, height: number): GridLayout {
  const safeCount = Number.isFinite(count) ? count : 1;
  const n = Math.max(1, Math.floor(safeCount));
  const w = Number.isFinite(width) && width > 0 ? width : 640;
  const h = Number.isFinite(height) && height > 0 ? height : 360;
  const aspect = w / h;
  let best: GridLayout = { columns: 1, rows: n };
  let bestScore = -Infinity;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const cellW = w / cols;
    const cellH = h / rows;
    const cellAspect = cellW / cellH;
    // Prefer cells close to 16:9, penalize empty slots and extreme shapes.
    const empty = cols * rows - n;
    const aspectPenalty = Math.abs(Math.log(cellAspect / (16 / 9)));
    const emptyPenalty = empty * 0.18;
    const balancePenalty = Math.abs((cols / rows) - aspect) * 0.05;
    const score = -aspectPenalty - emptyPenalty - balancePenalty;
    if (score > bestScore) { bestScore = score; best = { columns: cols, rows }; }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Quality control (outgoing presets + per-participant incoming requests)
// ---------------------------------------------------------------------------

/** Allowed maxHeight values for quality-request packets (0 = unrestricted). */
export const QUALITY_MAX_HEIGHTS = [0, 360, 480, 720] as const;
export type QualityMaxHeight = (typeof QUALITY_MAX_HEIGHTS)[number];

export interface QualityRequestPacket { type: "quality-request"; maxHeight: QualityMaxHeight }

/**
 * Validates a network-supplied quality-request packet. Returns null for anything
 * that is not exactly `{ type: "quality-request", maxHeight: <allowed> }`.
 */
export function parseQualityRequest(raw: unknown): QualityRequestPacket | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type !== "quality-request") return null;
  const mh = obj.maxHeight;
  if (typeof mh !== "number" || !Number.isFinite(mh)) return null;
  if ((QUALITY_MAX_HEIGHTS as readonly number[]).includes(mh)) return { type: "quality-request", maxHeight: mh as QualityMaxHeight };
  return null;
}

/**
 * Computes the RTCRtpEncodingParameters.scaleResolutionDownBy value needed to
 * bring a source track of `sourceHeight` down to `maxHeight` (0 = unrestricted
 * -> 1). Never returns a value below 1.
 */
export function computeScaleResolutionDownBy(sourceHeight: number, maxHeight: QualityMaxHeight): number {
  if (!maxHeight || !Number.isFinite(sourceHeight) || sourceHeight <= 0) return 1;
  const scale = sourceHeight / maxHeight;
  if (scale <= 1) return 1;
  return Math.max(1, Math.round(scale * 100) / 100);
}

/**
 * Suggested maxBitrate (bps) for an incoming quality request. 0 (unrestricted)
 * maps to null so callers can skip bitrate capping entirely.
 */
export function computeQualityBitrateBps(maxHeight: QualityMaxHeight): number | null {
  switch (maxHeight) {
    case 360: return 600_000;
    case 480: return 1_100_000;
    case 720: return 2_000_000;
    default: return null;
  }
}

export interface QualityPreset { id: string; label: string; maxHeight: number; frameRate?: number }

/**
 * Ideal height used for "Källa/Max" presets. `ideal` is a preference, so asking
 * for an absurdly large value makes the browser pick the largest resolution the
 * device actually supports — i.e. the true source quality. applyConstraints()
 * cannot *remove* a constraint, so we always overwrite it with a full set.
 */
export const SOURCE_MAX_HEIGHT_IDEAL = 4320;

/** Outgoing camera quality presets (applied via applyConstraints). */
export const CAMERA_QUALITY_PRESETS: readonly QualityPreset[] = [
  { id: "cam-720", label: "720p", maxHeight: 720 },
  { id: "cam-1080", label: "1080p", maxHeight: 1080 },
  { id: "cam-source", label: "Källa/Max", maxHeight: 0 },
];

/** Outgoing screen-share quality presets (applyConstraints + sender bitrate). */
export const SCREEN_QUALITY_PRESETS: readonly QualityPreset[] = [
  { id: "screen-720", label: "720p 30", maxHeight: 720, frameRate: 30 },
  { id: "screen-1080", label: "1080p 60", maxHeight: 1080, frameRate: 60 },
  { id: "screen-source", label: "Källa/4K", maxHeight: 0 },
];

/**
 * Maps a preset to a full getUserMedia video constraint set. Height is always
 * present (so a previous cap is overwritten); frameRate only when the preset
 * defines one (camera presets leave the device default frame rate alone).
 */
export function presetToVideoConstraints(preset: QualityPreset): MediaTrackConstraints {
  const out: MediaTrackConstraints = {
    height: { ideal: preset.maxHeight > 0 ? preset.maxHeight : SOURCE_MAX_HEIGHT_IDEAL },
  };
  if (preset.frameRate) out.frameRate = { ideal: preset.frameRate };
  return out;
}

/**
 * Suggested maxBitrate (bps) for an outgoing quality preset. Capped presets get
 * a headroom cap; 0 (Källa/Max) maps to null so no bitrate cap is applied.
 */
export function computeOutgoingBitrateBps(maxHeight: number): number | null {
  if (maxHeight >= 1080) return 4_000_000;
  if (maxHeight >= 720) return 2_000_000;
  return null;
}

/** Swedish label for an incoming-quality option (0 = Källa). */
export function qualityLabel(maxHeight: QualityMaxHeight): string {
  return maxHeight === 0 ? "Källa" : `${maxHeight}p`;
}

// ---------------------------------------------------------------------------
// Transient notice auto-clear
// ---------------------------------------------------------------------------

/** How long transient notices (device switched, clipboard confirmations) stay visible. */
export const TRANSIENT_NOTICE_MS = 4000;

export interface NoticeAutoClear {
  /** Shows a notice; transient ones auto-clear after TRANSIENT_NOTICE_MS. */
  show(text: string, transient: boolean): void;
  /** Clears any pending auto-clear timer (call on hangup/unload). */
  cancel(): void;
}

/**
 * Creates a notice dispatcher with an injectable scheduler so the timeout logic
 * is unit-testable without DOM or real timers. A newer notice always replaces
 * the pending one; cancel() stops any pending clear.
 */
export function createNoticeAutoClear<TId = ReturnType<typeof setTimeout>>(
  render: (text: string) => void,
  schedule: (fn: () => void, ms: number) => TId,
  unschedule: (id: TId) => void
): NoticeAutoClear {
  let timerId: TId | null = null;
  const cancel = (): void => {
    if (timerId != null) { unschedule(timerId); timerId = null; }
  };
  return {
    show(text: string, transient: boolean): void {
      cancel();
      render(text);
      if (transient && text) {
        timerId = schedule(() => { timerId = null; render(""); }, TRANSIENT_NOTICE_MS);
      }
    },
    cancel,
  };
}

// ---------------------------------------------------------------------------
// Mesh initiation (deterministic, glare-free)
// ---------------------------------------------------------------------------

/**
 * True when the local peer is the designated initiator for a peer pair.
 * The lexicographically lower PeerJS id always initiates data + camera calls,
 * so two peers never call each other simultaneously (glare) and never both
 * stay silent. Missing/equal ids never initiate.
 */
export function shouldInitiatePeerConnection(
  localPeerId: string | null | undefined,
  remotePeerId: string | null | undefined
): boolean {
  if (!localPeerId || !remotePeerId || localPeerId === remotePeerId) return false;
  return localPeerId < remotePeerId;
}

// ---------------------------------------------------------------------------
// Connection quality (per-participant stats classification)
// ---------------------------------------------------------------------------

export type ConnectionQualityLevel = 0 | 1 | 2 | 3 | 4;

export interface ConnectionQualityInput {
  /** Round-trip time in milliseconds (null/undefined when unknown). */
  rttMs?: number | null;
  /** Packet loss percentage (0-100) over the last interval. */
  packetLossPct?: number | null;
  /** Jitter in milliseconds. */
  jitterMs?: number | null;
  /** RTCPeerConnection.connectionState / iceConnectionState. */
  connectionState?: string | null;
}

export interface ConnectionQualityResult {
  level: ConnectionQualityLevel;
  label: string;
}

const QUALITY_LABELS: readonly string[] = ["Ingen anslutning", "Dålig", "Okej", "Bra", "Utmärkt"];

/**
 * Maps measured WebRTC stats to a Discord-style 0-4 quality level. The worst
 * metric decides the overall level. Thresholds follow common WebRTC guidance:
 * RTT <150 ms is good, packet loss <1% is good, jitter <30 ms is good.
 */
export function classifyConnectionQuality(input: ConnectionQualityInput): ConnectionQualityResult {
  const state = (input.connectionState || "").toLowerCase();
  if (state === "failed" || state === "closed" || state === "disconnected") {
    return { level: 0, label: QUALITY_LABELS[0] };
  }
  const rtt = typeof input.rttMs === "number" && Number.isFinite(input.rttMs) && input.rttMs >= 0 ? input.rttMs : null;
  const loss = typeof input.packetLossPct === "number" && Number.isFinite(input.packetLossPct) ? Math.max(0, input.packetLossPct) : null;
  const jitter = typeof input.jitterMs === "number" && Number.isFinite(input.jitterMs) && input.jitterMs >= 0 ? input.jitterMs : null;
  if (rtt == null && loss == null && jitter == null) {
    if (state === "new" || state === "connecting" || state === "checking" || state === "connected" || state === "completed") {
      return { level: 0, label: "Ansluter..." };
    }
    return { level: 0, label: "Okänd" };
  }
  let level: ConnectionQualityLevel = 4;
  const apply = (candidate: ConnectionQualityLevel): void => { if (candidate < level) level = candidate; };
  if (rtt != null) {
    if (rtt > 300) apply(1);
    else if (rtt > 150) apply(2);
    else if (rtt > 80) apply(3);
  }
  if (loss != null) {
    if (loss > 5) apply(1);
    else if (loss > 1.5) apply(2);
    else if (loss > 0.5) apply(3);
  }
  if (jitter != null) {
    if (jitter > 60) apply(1);
    else if (jitter > 30) apply(2);
    else if (jitter > 15) apply(3);
  }
  return { level, label: QUALITY_LABELS[level] };
}

export interface PacketCounters {
  packetsLost: number;
  packetsReceived: number;
}

/**
 * Packet loss percentage between two cumulative RTP counter samples. Returns
 * null until two samples exist (or counters are invalid) and 0 when no packets
 * were seen in the interval.
 */
export function computeIntervalPacketLossPct(
  prev: PacketCounters | null | undefined,
  cur: PacketCounters | null | undefined
): number | null {
  if (!prev || !cur) return null;
  if (!Number.isFinite(prev.packetsLost) || !Number.isFinite(prev.packetsReceived)) return null;
  if (!Number.isFinite(cur.packetsLost) || !Number.isFinite(cur.packetsReceived)) return null;
  const dLost = Math.max(0, cur.packetsLost - prev.packetsLost);
  const dReceived = Math.max(0, cur.packetsReceived - prev.packetsReceived);
  const total = dLost + dReceived;
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (dLost / total) * 100));
}

/** Up to two uppercase initials for Discord-style avatar placeholders. */
export function getDisplayInitials(name: string): string {
  const parts = (name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return Array.from(parts[0]).slice(0, 2).join("").toUpperCase();
  return (Array.from(parts[0])[0] + Array.from(parts[parts.length - 1])[0]).toUpperCase();
}

/** Deterministic 0-359 hue derived from a display name (avatar color). */
export function avatarHueForName(name: string): number {
  let hash = 0;
  for (const ch of name || "") {
    const cp = ch.codePointAt(0);
    if (cp != null) hash = (hash * 31 + cp) >>> 0;
  }
  return hash % 360;
}
