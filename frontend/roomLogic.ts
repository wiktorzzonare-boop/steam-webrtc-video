export const INVITE_PREFIX = "[SteamWebRTC]";
export const PEER_ID_PREFIX = "steamwebrtc-room-";
/**
 * Optional deployed web-guest client (https://.../). Empty by default so the
 * plugin never ships someone else's deployment URL; users set it once in the
 * invite dialog (persisted in localStorage as steamwebrtc.webInviteBaseUrl).
 */
export const DEFAULT_WEB_CLIENT_BASE_URL = "";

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
  return /^[a-f0-9]{12}$/i.test(roomId) || /^[a-zA-Z0-9_-]{8,32}$/.test(roomId);
}

export function extractInviteRoomId(text: string): string | null {
  if (typeof text !== "string" || !text) return null;
  // Invite messages: "[SteamWebRTC] Videosamtal (Rum: <id>) | ..." (new and legacy formats).
  const match = text.match(/\(Rum:\s*([a-zA-Z0-9_-]{8,64})\)/);
  if (match && isValidRoomId(match[1])) return match[1];
  // Query params: ?room=<id> or ?r=<id> (backwards compatible).
  const urlMatch = text.match(/[?&](?:r|room)=([a-zA-Z0-9_-]{8,64})(?![a-zA-Z0-9_-])/);
  if (urlMatch && isValidRoomId(urlMatch[1])) return urlMatch[1];
  // Hash formats: /#<id> or #<id> (primary format).
  const hashMatch = text.match(/#\/?([a-zA-Z0-9_-]{8,64})(?![a-zA-Z0-9_-])/);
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

export function isInviteExpired(ageMs: number | null, previousDay: boolean, maxAgeMs = 15 * 60 * 1000): boolean {
  if (previousDay) return true;
  if (ageMs == null) return false;
  return ageMs > maxAgeMs;
}

/**
 * Errors where Chromium/CEF may have opened the portal picker but failed after
 * the user dismissed it (SteamRT3 + PipeWire). These are safe to retry through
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
