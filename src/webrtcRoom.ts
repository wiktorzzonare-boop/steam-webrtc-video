import Peer, { type DataConnection, type MediaConnection } from "peerjs";
import type {
  CallState,
  JoinRoomOptions,
  ParticipantInfo,
  AppWindow,
  RoomParticipant,
  StreamKind,
} from "./types";

import {
  INVITE_PREFIX,
  PEER_ID_PREFIX,
  createRoomId as createRoomIdPure,
  extractInviteRoomId as extractInviteRoomIdPure,
  getKnownPeerIdsPure,
  isDesktopCaptureFallbackError,
  isValidRoomId as isValidRoomIdPure,
  shouldInitiatePeerConnection,
  shouldTakeOverCoordinatorPure,
  parseQualityRequest,
  computeScaleResolutionDownBy,
  computeQualityBitrateBps,
  computeOutgoingBitrateBps,
  presetToVideoConstraints,
  SCREEN_QUALITY_PRESETS,
  type QualityMaxHeight,
  type QualityPreset,
} from "./roomLogic";
import {
  buildVoiceIsolationAudioConstraints,
  createVoiceIsolationProcessor,
  readVoiceIsolationPreference,
  writeVoiceIsolationPreference,
} from "./audioFilter";
import {
  CHAT_MESSAGE_TYPE,
  createChatMessage,
  parseChatMessage,
  type ChatMessage,
} from "./chatMessage";

export { INVITE_PREFIX, PEER_ID_PREFIX };

const STUN_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

// Optional custom TURN server (fill in to enable TURN relay for strict NATs).
const TURN_SERVER_URL = ""; // e.g. "turn:turn.example.com:3478"
const TURN_USERNAME = "";
const TURN_CREDENTIAL = "";

export let activeRoomId: string | null = null;
export let isInCall = false;
export let isScreenSharing = false;

export const LOCAL_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 1280 },
  height: { ideal: 720 },
};

function getIceServers(): RTCIceServer[] {
  const iceServers: RTCIceServer[] = [...STUN_SERVERS];
  if (TURN_SERVER_URL && TURN_USERNAME && TURN_CREDENTIAL) {
    iceServers.push({
      urls: TURN_SERVER_URL,
      username: TURN_USERNAME,
      credential: TURN_CREDENTIAL,
    });
  }
  return iceServers;
}

export function createRoomId(): string {
  return createRoomIdPure();
}

export function isValidRoomId(roomId: string): boolean {
  return isValidRoomIdPure(roomId);
}

export function extractInviteRoomId(text: string): string | null {
  return extractInviteRoomIdPure(text);
}

function stopStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try { track.stop(); } catch { /* ignore */ }
  }
}

function getActiveLocalAudioTrack(state: CallState): MediaStreamTrack | null {
  return state.localStream?.getAudioTracks()[0] || null;
}

/** Replaces the audio track in the local stream without stopping the raw mic. */
function swapLocalAudioTrack(state: CallState, nextTrack: MediaStreamTrack): MediaStreamTrack | null {
  const stream = state.localStream;
  if (!stream) return null;
  const previous = stream.getAudioTracks()[0] || null;
  if (previous === nextTrack) return previous;
  if (previous) { try { stream.removeTrack(previous); } catch { /* ignore */ } }
  try { stream.addTrack(nextTrack); } catch { /* ignore */ }
  return previous;
}

function disposeVoiceIsolation(state: CallState): void {
  const processor = state.voiceIsolation;
  state.voiceIsolation = null;
  if (!processor) return;
  try { processor.dispose(); } catch { /* ignore */ }
}

function createOutgoingAudioTrack(state: CallState, rawTrack: MediaStreamTrack | null): MediaStreamTrack | null {
  state.rawAudioTrack = rawTrack;
  if (!rawTrack) return null;
  if (!state.voiceIsolationEnabled) return rawTrack;
  const processor = createVoiceIsolationProcessor(rawTrack, { win: state.opts?.win });
  if (!processor) {
    // Web Audio unavailable: never advertise isolation as active when the raw
    // microphone is what actually gets sent.
    state.voiceIsolationEnabled = false;
    writeVoiceIsolationPreference(state.opts?.win, false);
    return rawTrack;
  }
  state.voiceIsolation = processor;
  return processor.outputTrack;
}

async function replaceAudioTrackForSenders(state: CallState, newTrack: MediaStreamTrack): Promise<void> {
  for (const [peerId, p] of state.participants.entries()) {
    const pc = getPeerConnection(p.mediaConn);
    if (!pc) continue;
    const sender = pc.getSenders().find((s) => s.track?.kind === "audio");
    if (sender) {
      try { await sender.replaceTrack(newTrack); } catch (err) { console.warn("[webrtc-room] replaceTrack audio failed for", peerId, err); }
    } else {
      try {
        closeMediaConn(p.mediaConn);
        p.mediaConn = null;
        if (state.opts) placeCameraCall(state, state.opts, peerId);
      } catch (err) { console.warn("[webrtc-room] audio renegotiation failed for", peerId, err); }
    }
  }
}

/**
 * Toggles Discord-style voice isolation live. Never renegotiates the call:
 * every audio RTCRtpSender is switched with replaceTrack(). When disabled the
 * Web Audio graph (and its AudioContext) is closed immediately.
 */
export async function setVoiceIsolationEnabled(state: CallState, enabled: boolean, win?: AppWindow): Promise<boolean> {
  state.voiceIsolationEnabled = !!enabled;
  writeVoiceIsolationPreference(win ?? state.opts?.win, enabled);

  const raw = state.rawAudioTrack;
  if (!state.localStream || !raw) {
    if (state.localStream) state.emit({ type: "local-stream", stream: state.localStream });
    return false;
  }

  const current = getActiveLocalAudioTrack(state);
  const wasEnabled = current?.enabled ?? raw.enabled;
  disposeVoiceIsolation(state);

  let next: MediaStreamTrack = raw;
  if (enabled) {
    const processor = createVoiceIsolationProcessor(raw, { win: win ?? state.opts?.win });
    if (processor) {
      state.voiceIsolation = processor;
      next = processor.outputTrack;
    } else {
      // Web Audio is unavailable: keep sending the raw microphone and report
      // the toggle as off so the UI does not claim isolation is active.
      state.voiceIsolationEnabled = false;
      writeVoiceIsolationPreference(win ?? state.opts?.win, false);
    }
  }
  next.enabled = wasEnabled;
  const previous = swapLocalAudioTrack(state, next);
  if (previous && previous !== raw) {
    try { previous.stop(); } catch { /* ignore */ }
  }
  await replaceAudioTrackForSenders(state, next);
  state.emit({ type: "local-stream", stream: state.localStream });
  return !!state.voiceIsolation;
}

/**
 * Resolves the preferred DataConnection for a single participant: a direct
 * mesh channel when open, otherwise the coordinator link (host-side coordConn
 * or the guest's shared coordinatorConn to the host).
 */
function participantDataConn(state: CallState, peerId: string): DataConnection | null {
  const p = state.participants.get(peerId);
  if (p?.dataConn?.open) return p.dataConn;
  if (p?.coordConn?.open) return p.coordConn;
  if (peerId === state.coordinatorLocalId && state.coordinatorConn?.open) return state.coordinatorConn;
  return p?.dataConn || p?.coordConn || null;
}

function sendToParticipant(state: CallState, peerId: string, payload: unknown): void {
  safeSend(participantDataConn(state, peerId), payload);
}

function sendToAllDataChannels(state: CallState, payload: unknown): void {
  const sent = new Set<DataConnection>();
  for (const peerId of state.participants.keys()) {
    const conn = participantDataConn(state, peerId);
    if (conn?.open && !sent.has(conn)) { sent.add(conn); safeSend(conn, payload); }
  }
  if (state.coordinatorConn?.open && !sent.has(state.coordinatorConn)) {
    sent.add(state.coordinatorConn);
    safeSend(state.coordinatorConn, payload);
  }
}

/** Sends one validated chat packet to every connected participant. */
export function sendChatMessage(state: CallState | null | undefined, text: string): ChatMessage | null {
  if (!state || state.intentionalHangup) return null;
  const message = createChatMessage({
    text,
    senderId: state.localPeer?.id || "local",
    senderName: state.localDisplayName,
  });
  if (!message) return null;
  state.seenChatIds.add(message.id);
  sendToAllDataChannels(state, message);
  state.emit({ type: "chat-message", message });
  return message;
}

function closeDataConn(conn: DataConnection | null | undefined): void {
  if (!conn) return;
  try { conn.close(); } catch { /* ignore */ }
}

function closeMediaConn(conn: MediaConnection | null | undefined): void {
  if (!conn) return;
  try { conn.close(); } catch { /* ignore */ }
}

function createPeer(id: string | undefined): Peer {
  return new Peer(id as string, {
    debug: 0,
    config: { iceServers: getIceServers() },
  });
}

function waitForOpen(peer: Peer, timeoutMs = 10000): Promise<string> {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error("Peer open timeout"));
    }, timeoutMs);
    peer.once("open", (id: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(id);
    });
    peer.once("error", (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function getDisplayNameFallback(): string {
  return `User-${Math.random().toString(36).slice(2, 6)}`;
}

function safeSend(conn: DataConnection | null | undefined, payload: unknown): void {
  if (!conn || !conn.open) return;
  try { conn.send(payload); } catch (err) { console.warn("[webrtc-room] Kunde inte skicka data:", err); }
}

function participantList(state: CallState): ParticipantInfo[] {
  const list: ParticipantInfo[] = [];
  if (state.localPeer?.id) {
    list.push({ peerId: state.localPeer.id, displayName: state.localDisplayName, isGuest: false });
  }
  for (const p of state.participants.values()) {
    if (p.peerId) list.push({ peerId: p.peerId, displayName: p.displayName || p.peerId, isGuest: p.isGuest });
  }
  const seen = new Set<string>();
  return list.filter((p) => {
    if (seen.has(p.peerId)) return false;
    seen.add(p.peerId);
    return true;
  });
}

function ensureParticipant(state: CallState, peerId: string, displayName?: string, isGuest = false): RoomParticipant {
  let p = state.participants.get(peerId);
  if (!p) {
    p = {
      peerId,
      displayName: displayName || peerId,
      stream: null,
      screenStream: null,
      mediaConn: null,
      screenConn: null,
      incomingScreenConn: null,
      dataConn: null,
      coordConn: null,
      audioMuted: false,
      videoMuted: false,
      isGuest,
    };
    state.participants.set(peerId, p);
  } else {
    if (displayName && p.displayName !== displayName) p.displayName = displayName;
    if (isGuest) p.isGuest = true;
  }
  return p;
}

function removeParticipant(state: CallState, peerId: string): RoomParticipant | null {
  const p = state.participants.get(peerId);
  if (!p) return null;
  closeMediaConn(p.mediaConn);
  closeMediaConn(p.screenConn);
  closeMediaConn(p.incomingScreenConn);
  closeDataConn(p.dataConn);
  closeDataConn(p.coordConn);
  stopStream(p.stream);
  stopStream(p.screenStream);
  state.participants.delete(peerId);
  return p;
}

function notifyParticipantsChanged(state: CallState): void {
  state.emit({ type: "participants-changed" });
}

function broadcastRoster(state: CallState): void {
  if (!state.isCoordinator) return;
  const roster = participantList(state);
  for (const peerId of state.participants.keys()) {
    sendToParticipant(state, peerId, { type: "roster", participants: roster });
  }
}

function isCoordinatorPeerId(state: CallState, peerId: string): boolean {
  return peerId === `${PEER_ID_PREFIX}${state.roomId}`;
}

function getCoordinatorId(roomId: string): string {
  return `${PEER_ID_PREFIX}${roomId}`;
}

/** All known remote peer ids (the participants map keys). */
function collectParticipantIds(state: CallState): string[] {
  const participantIds: string[] = [];
  for (const peerId of state.participants.keys()) {
    if (peerId) participantIds.push(peerId);
  }
  return participantIds;
}

function getKnownPeerIds(state: CallState): string[] {
  return getKnownPeerIdsPure(state.localPeer?.id || null, collectParticipantIds(state), state.roomId);
}

function shouldTakeOverCoordinator(state: CallState): boolean {
  return shouldTakeOverCoordinatorPure({
    isCoordinator: state.isCoordinator,
    hasCoordinatorPeer: !!state.coordinatorPeer,
    intentionalHangup: state.intentionalHangup,
    localPeerId: state.localPeer?.id || null,
    participantIds: collectParticipantIds(state),
    roomId: state.roomId,
  });
}

function scheduleCoordinatorTakeover(state: CallState, opts: JoinRoomOptions): void {
  if (state.intentionalHangup || state.isCoordinator || state.coordinatorPeer || state.takeoverTimer != null) return;
  const localId = state.localPeer?.id;
  if (!localId) return;
  const ids = getKnownPeerIds(state);
  const rank = Math.max(0, ids.indexOf(localId));
  const delay = 150 * rank + 80;
  state.takeoverTimer = opts.win.setTimeout(() => {
    state.takeoverTimer = null;
    if (state.intentionalHangup || state.isCoordinator || state.coordinatorPeer) return;
    if (!shouldTakeOverCoordinator(state)) {
      // Not the chosen one; wait a bit then connect as client to whoever claimed coordinator.
      opts.win.setTimeout(() => {
        if (state.intentionalHangup || state.isCoordinator || state.coordinatorConn?.open) return;
        void connectToCoordinator(state, opts, getCoordinatorId(state.roomId), 4000);
      }, 400);
      return;
    }
    void becomeCoordinator(state, opts, getCoordinatorId(state.roomId), true).catch((err) => {
      console.warn("[webrtc-room] Coordinator takeover misslyckades:", err);
    });
  }, delay);
}

function metadataKind(md: unknown): StreamKind {
  const m = md as { streamType?: string } | null | undefined;
  return m?.streamType === "screen" ? "screen" : "camera";
}

export function getPeerConnection(conn: MediaConnection | null | undefined): RTCPeerConnection | null {
  return ((conn as unknown as { peerConnection?: RTCPeerConnection } | null)?.peerConnection) ?? null;
}

export function getPrimaryPeerConnectionForParticipant(p: RoomParticipant): RTCPeerConnection | null {
  return getPeerConnection(p.mediaConn) || getPeerConnection(p.incomingScreenConn) || getPeerConnection(p.screenConn);
}

// ---------------------------------------------------------------------------
// Quality control: outgoing presets + per-participant incoming requests
// ---------------------------------------------------------------------------

/**
 * Applies an incoming quality request from `peerId`: caps the resolution/bitrate
 * of every video sender we use toward that peer (camera + screen connections).
 * Only that peer's RTCPeerConnection(s) are touched — never the whole room.
 */
function applyIncomingQualityLimit(state: CallState, peerId: string, maxHeight: QualityMaxHeight): void {
  const p = state.participants.get(peerId);
  if (!p) return;
  const pcs: Array<RTCPeerConnection | null> = [
    getPeerConnection(p.mediaConn),
    getPeerConnection(p.screenConn),
    getPeerConnection(p.incomingScreenConn),
  ];
  for (const pc of pcs) {
    if (!pc) continue;
    let senders: RTCRtpSender[];
    try { senders = pc.getSenders(); } catch { continue; }
    for (const sender of senders) {
      if (sender.track?.kind !== "video") continue;
      try {
        const params = sender.getParameters();
        const encodings = params.encodings && params.encodings.length > 0 ? params.encodings : [{}];
        const sourceHeight = sender.track.getSettings?.().height || 0;
        const scale = computeScaleResolutionDownBy(sourceHeight, maxHeight);
        const bitrate = computeQualityBitrateBps(maxHeight);
        for (const enc of encodings) {
          enc.scaleResolutionDownBy = scale;
          if (bitrate != null) enc.maxBitrate = bitrate;
          else delete enc.maxBitrate;
        }
        params.encodings = encodings;
        void sender.setParameters(params).catch((err) => { console.warn("[webrtc-room] quality setParameters failed:", err); });
      } catch (err) { console.warn("[webrtc-room] quality-request apply failed:", err); }
    }
  }
}

/** Caps the maxBitrate of every sender carrying `track` (identity match). */
function capTrackSendersBitrate(state: CallState, track: MediaStreamTrack, bitrate: number | null): void {
  for (const [, p] of state.participants.entries()) {
    for (const conn of [p.mediaConn, p.screenConn]) {
      const pc = getPeerConnection(conn);
      if (!pc) continue;
      let senders: RTCRtpSender[];
      try { senders = pc.getSenders(); } catch { continue; }
      for (const sender of senders) {
        if (sender.track !== track) continue;
        try {
          const params = sender.getParameters();
          const encodings = params.encodings && params.encodings.length > 0 ? params.encodings : [{}];
          for (const enc of encodings) {
            if (bitrate != null) enc.maxBitrate = bitrate;
            else delete enc.maxBitrate;
          }
          params.encodings = encodings;
          void sender.setParameters(params).catch((err) => { console.warn("[webrtc-room] bitrate cap failed:", err); });
        } catch (err) { console.warn("[webrtc-room] sender bitrate cap failed:", err); }
      }
    }
  }
}

/**
 * Applies an outgoing camera quality preset by re-constraining the local camera
 * track (applyConstraints) and capping sender bitrate. Returns false when there
 * is no live camera track.
 */
export async function setOutgoingCameraQuality(state: CallState, preset: QualityPreset): Promise<boolean> {
  const track = state.localStream?.getVideoTracks()[0];
  if (!track) return false;
  try { await track.applyConstraints(presetToVideoConstraints(preset)); } catch (err) { console.warn("[webrtc-room] Kunde inte ändra kamerakvalitet:", err); }
  capTrackSendersBitrate(state, track, computeOutgoingBitrateBps(preset.maxHeight));
  return true;
}

/**
 * Applies an outgoing screen-share quality preset: applyConstraints on the screen
 * track plus a sender maxBitrate cap. Returns false when not screen sharing.
 */
export async function setOutgoingScreenQuality(state: CallState, preset: QualityPreset): Promise<boolean> {
  state.screenQualityPreset = preset;
  const track = state.screenStream?.getVideoTracks()[0];
  if (!track) return false;
  try { await track.applyConstraints(presetToVideoConstraints(preset)); } catch (err) { console.warn("[webrtc-room] Kunde inte ändra skärmkvalitet:", err); }
  capTrackSendersBitrate(state, track, computeOutgoingBitrateBps(preset.maxHeight));
  return true;
}

/**
 * Sends a validated quality-request packet to a single peer, asking them to cap
 * the resolution of the video stream they send us. Returns false when there is
 * no open DataConnection to that peer.
 */
export function sendQualityRequestToPeer(state: CallState, peerId: string, maxHeight: QualityMaxHeight): boolean {
  const conn = participantDataConn(state, peerId);
  if (!conn || !conn.open) return false;
  safeSend(conn, { type: "quality-request", maxHeight });
  return true;
}

function setupCameraMediaConn(state: CallState, opts: JoinRoomOptions, conn: MediaConnection): void {
  const remotePeerId = conn.peer;
  const p = ensureParticipant(state, remotePeerId);
  if (p.mediaConn && p.mediaConn !== conn) closeMediaConn(p.mediaConn);
  p.mediaConn = conn;

  conn.on("stream", (remoteStream: MediaStream) => {
    if (state.intentionalHangup) return;
    const rp = ensureParticipant(state, remotePeerId);
    if (rp.stream && rp.stream !== remoteStream) stopStream(rp.stream);
    rp.stream = remoteStream;
    console.log("[webrtc-room] Remote camera stream:", remotePeerId, "audio=", remoteStream.getAudioTracks().length, "video=", remoteStream.getVideoTracks().length);
    opts.onEvent({ type: "remote-stream", peerId: remotePeerId, stream: remoteStream, kind: "camera" });
  });
  conn.on("close", () => {
    const rp = state.participants.get(remotePeerId);
    if (rp && rp.mediaConn === conn) {
      rp.mediaConn = null;
      if (rp.stream) { stopStream(rp.stream); rp.stream = null; }
      const fullyGone = !rp.dataConn && !rp.coordConn && !rp.screenConn && !rp.incomingScreenConn && !rp.stream && !rp.screenStream;
      if (fullyGone) {
        state.participants.delete(remotePeerId);
        opts.onEvent({ type: "remote-left", peerId: remotePeerId });
      } else {
        opts.onEvent({ type: "remote-stream", peerId: remotePeerId, stream: null, kind: "camera" });
      }
      notifyParticipantsChanged(state);
      if (state.isCoordinator) broadcastRoster(state);
    }
  });
  conn.on("error", (err: Error) => {
    console.warn("[webrtc-room] MediaConnection error:", remotePeerId, err);
  });
}

function setupScreenMediaConn(state: CallState, opts: JoinRoomOptions, conn: MediaConnection, outbound: boolean): void {
  const remotePeerId = conn.peer;
  const p = ensureParticipant(state, remotePeerId);
  if (outbound) {
    if (p.screenConn && p.screenConn !== conn) closeMediaConn(p.screenConn);
    p.screenConn = conn;
  } else {
    if (p.incomingScreenConn && p.incomingScreenConn !== conn) closeMediaConn(p.incomingScreenConn);
    p.incomingScreenConn = conn;
  }

  conn.on("stream", (remoteStream: MediaStream) => {
    if (state.intentionalHangup) return;
    const rp = ensureParticipant(state, remotePeerId);
    if (rp.screenStream && rp.screenStream !== remoteStream) stopStream(rp.screenStream);
    rp.screenStream = remoteStream;
    opts.onEvent({ type: "remote-stream", peerId: remotePeerId, stream: remoteStream, kind: "screen" });
  });

  const cleanup = () => {
    const rp = state.participants.get(remotePeerId);
    if (!rp) return;
    const isMine = (outbound && rp.screenConn === conn) || (!outbound && rp.incomingScreenConn === conn);
    if (!isMine) return;
    if (outbound) rp.screenConn = null;
    else rp.incomingScreenConn = null;
    if (rp.screenStream) { stopStream(rp.screenStream); rp.screenStream = null; }
    opts.onEvent({ type: "remote-stream", peerId: remotePeerId, stream: null, kind: "screen" });
    notifyParticipantsChanged(state);
  };

  conn.on("close", cleanup);
  conn.on("error", (err: Error) => {
    console.warn("[webrtc-room] Screen MediaConnection error:", remotePeerId, err);
  });
}

function placeCameraCall(state: CallState, opts: JoinRoomOptions, remotePeerId: string): void {
  const localPeer = state.localPeer;
  const localStream = state.localStream;
  if (!localPeer) return;
  if (!localStream) {
    console.warn("[webrtc-room] Ingen lokal stream att ringa med (ännu):", remotePeerId);
    return;
  }
  if (localStream.getTracks().length === 0) {
    console.warn("[webrtc-room] Lokal stream saknar spår, ringer inte peer:", remotePeerId);
  }
  const p = ensureParticipant(state, remotePeerId);
  if (p.mediaConn) return;
  try {
    const conn = localPeer.call(remotePeerId, localStream, {
      metadata: { displayName: state.localDisplayName, roomId: state.roomId, streamType: "camera" },
    });
    if (!conn) return;
    p.mediaConn = conn;
    setupCameraMediaConn(state, opts, conn);
  } catch (err) {
    console.warn("[webrtc-room] Kunde inte ringa peer:", remotePeerId, err);
  }
}

function placeScreenCall(state: CallState, opts: JoinRoomOptions, remotePeerId: string): void {
  const localPeer = state.localPeer;
  const screenStream = state.screenStream;
  if (!localPeer || !screenStream) return;
  const p = ensureParticipant(state, remotePeerId);
  if (p.screenConn) return;
  try {
    const conn = localPeer.call(remotePeerId, screenStream, {
      metadata: { displayName: state.localDisplayName, roomId: state.roomId, streamType: "screen" },
    });
    if (!conn) return;
    p.screenConn = conn;
    setupScreenMediaConn(state, opts, conn, true);
  } catch (err) {
    console.warn("[webrtc-room] Kunde inte dela skärm till peer:", remotePeerId, err);
  }
}

function maybeConnectToPeer(state: CallState, opts: JoinRoomOptions, remotePeerId: string): void {
  const localId = state.localPeer?.id;
  const localPeer = state.localPeer;
  if (!localId || !localPeer || !remotePeerId || localId === remotePeerId) return;
  if (isCoordinatorPeerId(state, remotePeerId)) return;
  const existing = state.participants.get(remotePeerId);
  // Host and guest already share the reliable coordinator link; do not open a
  // second direct data channel from the guest side while that link is open.
  const hasCoordLink = !!existing?.coordConn?.open
    || !!(state.coordinatorConn?.open && remotePeerId === state.coordinatorLocalId);

  // Deterministic tie-breaking: lower id initiates camera/data.
  if (shouldInitiatePeerConnection(localId, remotePeerId)) {
    if (!hasCoordLink && (!existing?.dataConn || !existing.dataConn.open)) {
      try {
        const dconn = localPeer.connect(remotePeerId, { reliable: true, metadata: { displayName: state.localDisplayName } });
        if (dconn) setupDataConn(state, opts, dconn);
      } catch (err) {
        console.warn("[webrtc-room] Kunde inte öppna data-kanal:", err);
      }
    }
    if (!existing?.mediaConn) {
      placeCameraCall(state, opts, remotePeerId);
    }
  }

  // Screen share is published by the sharer to all peers (independent of tie-breaker) when active.
  if (state.screenStream && !existing?.screenConn) {
    placeScreenCall(state, opts, remotePeerId);
  }
}

function broadcastScreenState(state: CallState, active: boolean): void {
  sendToAllDataChannels(state, { type: active ? "screen-start" : "screen-stop", peerId: state.localPeer?.id, displayName: state.localDisplayName });
}

/**
 * Builds a "media-state" packet describing the local mic/camera state. Derived
 * from the local stream's tracks: micMuted = no enabled audio track, cameraOn =
 * at least one enabled video track. Sent to peers on every DataConnection open
 * and whenever the local user toggles mic/camera.
 */
function localMediaStatePacket(state: CallState): { type: "media-state"; micMuted: boolean; cameraOn: boolean } {
  const audio = state.localStream?.getAudioTracks() || [];
  const video = state.localStream?.getVideoTracks() || [];
  return { type: "media-state", micMuted: !audio.some((t) => t.enabled), cameraOn: video.some((t) => t.enabled) };
}

/** Broadcasts the local mic/camera state to every connected peer. */
export function publishLocalMediaState(state: CallState | null | undefined): void {
  if (!state || state.intentionalHangup) return;
  sendToAllDataChannels(state, localMediaStatePacket(state));
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function safeName(v: unknown, fallback: string): string {
  if (typeof v !== "string") return fallback;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 32);
  return s || fallback;
}

function safePeerId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s.length > 128) return null;
  if (!/^[a-zA-Z0-9:_-]+$/.test(s)) return null;
  return s;
}

/**
 * The coordinator connection is addressed by the room peer id, but all packets
 * on it (announce, media-state, chat, quality-request, leave) originate from
 * the coordinator's real local peer. Resolve and remember that id from the
 * announce packet so media-state/chat stay attributed to the right participant.
 */
function resolveCoordinatorSender(state: CallState, coordinatorId: string, data: unknown): string {
  if (isObject(data) && data.type === "announce") {
    const announced = safePeerId(data.peerId);
    if (announced) state.coordinatorLocalId = announced;
  }
  return state.coordinatorLocalId || coordinatorId;
}

function handleDataMessage(state: CallState, opts: JoinRoomOptions, fromPeerId: string, data: unknown, viaCoordinator = false): void {
  if (state.intentionalHangup) return;
  if (!isObject(data)) return;
  const msg = data;
  const type = typeof msg.type === "string" ? msg.type : "";
  if (!type) return;

  if (type === "announce") {
    const peerId = safePeerId(msg.peerId) || fromPeerId;
    const name = safeName(msg.displayName, peerId);
    const isGuest = msg.isGuest === true;
    const p = ensureParticipant(state, peerId, name, isGuest);
    p.displayName = name;
    p.isGuest = isGuest;
    notifyParticipantsChanged(state);
    if (state.isCoordinator) {
      broadcastRoster(state);
    }
    // Deterministic mesh initiation: only the lower peer id opens the data
    // channel and camera call; both sides learn about each other here.
    maybeConnectToPeer(state, opts, peerId);
    if (state.screenStream) {
      sendToParticipant(state, peerId, { type: "screen-start", peerId: state.localPeer?.id, displayName: state.localDisplayName });
    }
    return;
  }

  if (type === "roster" && Array.isArray(msg.participants)) {
    for (const item of msg.participants) {
      if (!isObject(item)) continue;
      const peerId = safePeerId(item.peerId);
      const displayName = safeName(item.displayName, peerId || "Okänd");
      if (!peerId || peerId === state.localPeer?.id) continue;
      ensureParticipant(state, peerId, displayName, item.isGuest === true);
      maybeConnectToPeer(state, opts, peerId);
    }
    notifyParticipantsChanged(state);
    return;
  }

  if (type === CHAT_MESSAGE_TYPE) {
    // Only the canonical coordinator may relay a chat packet on behalf of the
    // original sender; every other sender id stays pinned to its connection.
    const chat = parseChatMessage(msg, fromPeerId, Date.now(), viaCoordinator || isCoordinatorPeerId(state, fromPeerId));
    if (!chat) return;
    if (!state.seenChatIds.has(chat.id)) {
      state.seenChatIds.add(chat.id);
      state.emit({ type: "chat-message", message: chat });
    }
    // Coordinator relays chat so rooms with coordinator-only DataChannels keep
    // working even before every guest has a direct mesh connection. Never relay
    // an already-relayed packet (prevents relay loops).
    if (state.isCoordinator && msg.relayed !== true) {
      for (const peerId of state.participants.keys()) {
        if (peerId === fromPeerId) continue;
        sendToParticipant(state, peerId, { ...chat, relayed: true });
      }
    }
    return;
  }

  if (type === "screen-start") {
    const peerId = safePeerId(msg.peerId) || fromPeerId;
    const name = safeName(msg.displayName, peerId);
    ensureParticipant(state, peerId, name);
    return;
  }

  if (type === "screen-stop") {
    const peerId = safePeerId(msg.peerId) || fromPeerId;
    const p = state.participants.get(peerId);
    if (p) {
      if (p.incomingScreenConn) { closeMediaConn(p.incomingScreenConn); p.incomingScreenConn = null; }
      if (p.screenStream) { stopStream(p.screenStream); p.screenStream = null; }
      opts.onEvent({ type: "remote-stream", peerId, stream: null, kind: "screen" });
      notifyParticipantsChanged(state);
    }
    return;
  }

  if (type === "media-state") {
    // Remote peer reports its mic/camera state. Track it on the participant so
    // the UI can render muted-mic badges and camera-off placeholders. Only
    // update known participants: a late packet must not resurrect a peer that
    // already left (announce always precedes media-state on the same conn).
    const p = state.participants.get(fromPeerId);
    if (!p) return;
    const micMuted = msg.micMuted === true;
    const cameraOn = msg.cameraOn === true;
    if (p.audioMuted === micMuted && p.videoMuted === !cameraOn) return;
    p.audioMuted = micMuted;
    p.videoMuted = !cameraOn;
    notifyParticipantsChanged(state);
    return;
  }

  if (type === "quality-request") {
    // A peer asks us to cap the resolution of the video we send them. Validate
    // the packet and apply the limit exclusively on that peer's connection(s).
    const req = parseQualityRequest(msg);
    if (!req) return;
    applyIncomingQualityLimit(state, fromPeerId, req.maxHeight);
    return;
  }

  if (type === "leave" || type === "peer-left") {
    const peerId = safePeerId(msg.peerId) || fromPeerId;
    removeParticipant(state, peerId);
    if (state.isCoordinator) broadcastRoster(state);
    opts.onEvent({ type: "remote-left", peerId });
    notifyParticipantsChanged(state);
  }
}

function setupDataConn(state: CallState, opts: JoinRoomOptions, conn: DataConnection, fromCoordinatorPeer = false): void {
  const remotePeerId = conn.peer;

  if (isCoordinatorPeerId(state, remotePeerId)) {
    if (state.coordinatorConn && state.coordinatorConn !== conn) closeDataConn(state.coordinatorConn);
    state.coordinatorConn = conn;
    conn.on("open", () => {
      if (state.intentionalHangup) return;
      safeSend(conn, { type: "announce", peerId: state.localPeer?.id, displayName: state.localDisplayName, isGuest: false });
      safeSend(conn, localMediaStatePacket(state));
      if (state.screenStream) safeSend(conn, { type: "screen-start", peerId: state.localPeer?.id, displayName: state.localDisplayName });
    });
    conn.on("data", (data: unknown) => {
      const senderId = resolveCoordinatorSender(state, remotePeerId, data);
      handleDataMessage(state, opts, senderId, data, true);
    });
    conn.on("close", () => {
      if (state.coordinatorConn === conn) {
        state.coordinatorConn = null;
        state.coordinatorLocalId = null;
      }
      // Coordinator left/freed the room ID: remaining peers elect a new coordinator.
      if (!state.intentionalHangup && !state.isCoordinator) {
        scheduleCoordinatorTakeover(state, opts);
      }
    });
    conn.on("error", (err: Error) => { console.warn("[webrtc-room] Coordinator DataConnection error:", err); });
    return;
  }

  // Ignore liveness probe connections (join liveness check). Do not create participant state.
  const meta = (conn as unknown as { metadata?: unknown }).metadata as { probe?: boolean } | undefined;
  if (meta?.probe) {
    conn.on("open", () => { try { conn.close(); } catch { /* ignore */ } });
    conn.on("error", () => { /* ignore */ });
    return;
  }

  const p = ensureParticipant(state, remotePeerId);
  // Connections accepted on the room coordinator peer are guest coordinator
  // links; keep them separate from direct mesh dataConn channels so opening a
  // direct channel never closes the room's control link.
  if (fromCoordinatorPeer) {
    if (p.coordConn && p.coordConn !== conn) closeDataConn(p.coordConn);
    p.coordConn = conn;
  } else {
    if (p.dataConn && p.dataConn !== conn) closeDataConn(p.dataConn);
    p.dataConn = conn;
  }

  conn.on("open", () => {
    if (state.intentionalHangup) return;
    safeSend(conn, { type: "announce", peerId: state.localPeer?.id, displayName: state.localDisplayName });
    safeSend(conn, localMediaStatePacket(state));
    if (state.screenStream) {
      safeSend(conn, { type: "screen-start", peerId: state.localPeer?.id, displayName: state.localDisplayName });
    }
    if (state.isCoordinator) broadcastRoster(state);
  });
  conn.on("data", (data: unknown) => handleDataMessage(state, opts, remotePeerId, data, false));
  conn.on("close", () => {
    const rp = state.participants.get(remotePeerId);
    if (rp) {
      if (fromCoordinatorPeer && rp.coordConn === conn) rp.coordConn = null;
      if (!fromCoordinatorPeer && rp.dataConn === conn) rp.dataConn = null;
    }
    if (state.isCoordinator) {
      const rp2 = state.participants.get(remotePeerId);
      if (rp2 && !rp2.dataConn && !rp2.coordConn && !rp2.mediaConn && !rp2.incomingScreenConn && !rp2.screenConn && !rp2.stream && !rp2.screenStream) {
        removeParticipant(state, remotePeerId);
        broadcastRoster(state);
        opts.onEvent({ type: "remote-left", peerId: remotePeerId });
        notifyParticipantsChanged(state);
      } else {
        broadcastRoster(state);
      }
    }
  });
  conn.on("error", (err: Error) => { console.warn("[webrtc-room] DataConnection error:", remotePeerId, err); });
}

async function connectToCoordinator(state: CallState, opts: JoinRoomOptions, coordinatorId: string, timeoutMs = 5000): Promise<void> {
  const localPeer = state.localPeer;
  if (!localPeer) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => { if (settled) return; settled = true; resolve(); };
    try {
      const conn = localPeer.connect(coordinatorId, { reliable: true, metadata: { displayName: state.localDisplayName } });
      if (!conn) { finish(); return; }
      setupDataConn(state, opts, conn);
      conn.once("open", () => finish());
      conn.once("error", () => finish());
      setTimeout(finish, timeoutMs);
    } catch {
      finish();
    }
  });
}

async function becomeCoordinator(state: CallState, opts: JoinRoomOptions, coordinatorId: string, connectOnUnavailable = true): Promise<boolean> {
  const coordPeer = createPeer(coordinatorId);
  state.coordinatorPeer = coordPeer;
  state.isCoordinator = true;
  let unavailable = false;

  coordPeer.on("connection", (conn: DataConnection) => { setupDataConn(state, opts, conn, true); });
  coordPeer.on("error", (err: Error & { type?: string }) => {
    if (err.type === "unavailable-id") { unavailable = true; return; }
    console.warn("[webrtc-room] Coordinator peer error:", err);
  });

  try {
    await waitForOpen(coordPeer, 8000);
    console.log("[webrtc-room] Coordinator för rum:", state.roomId);
    return true;
  } catch (err) {
    state.isCoordinator = false;
    try { coordPeer.destroy(); } catch { /* ignore */ }
    state.coordinatorPeer = null;
    if (unavailable || (err as { type?: string } | null)?.type === "unavailable-id") {
      console.log("[webrtc-room] Rum finns redan, ansluter som klient:", state.roomId);
    } else {
      console.warn("[webrtc-room] Kunde inte bli coordinator, ansluter som klient:", err);
    }
    if (connectOnUnavailable) {
      await connectToCoordinator(state, opts, coordinatorId);
    }
    return false;
  }
}


async function ensureLocalAudioFallback(win: AppWindow, videoConstraints: MediaStreamConstraints["video"]): Promise<MediaStream | null> {
  const nav = win.navigator as Navigator & { mediaDevices?: MediaDevices };
  if (!nav.mediaDevices?.getUserMedia) return null;
  const audioConstraints = buildVoiceIsolationAudioConstraints();
  try {
    return await nav.mediaDevices.getUserMedia({ video: videoConstraints, audio: audioConstraints });
  } catch (err) {
    console.warn("[webrtc-room] getUserMedia(video+audio) misslyckades, försöker enbart ljud:", err);
    try {
      return await nav.mediaDevices.getUserMedia({ video: false, audio: audioConstraints });
    } catch (err2) {
      console.warn("[webrtc-room] getUserMedia(audio-only) misslyckades:", err2);
      return null;
    }
  }
}

export async function getLocalMedia(win: AppWindow): Promise<{ stream: MediaStream; note: string }> {
  const nav = win.navigator as Navigator & { mediaDevices?: MediaDevices };
  if (!nav.mediaDevices || !nav.mediaDevices.getUserMedia) {
    throw new Error("Kamera/mikrofon är inte tillgänglig i denna webbläsare (getUserMedia saknas). Använd en modern webbläsare över HTTPS.");
  }

  let stream: MediaStream | null = null;
  let note = "";

  // Prefer camera+mic, but if camera is busy/missing (NotFoundError/NotReadableError/etc), always retry audio-only.
  stream = await ensureLocalAudioFallback(win, LOCAL_VIDEO_CONSTRAINTS);
  if (stream && stream.getVideoTracks().length === 0 && stream.getAudioTracks().length > 0) {
    note = "Ingen kamera hittades/upptagen, kör enbart ljud.";
  }
  if (!stream) {
    stream = await ensureLocalAudioFallback(win, true);
    if (stream && stream.getVideoTracks().length === 0 && stream.getAudioTracks().length > 0) {
      note = "Ingen kamera hittades/upptagen, kör enbart ljud.";
    }
  }

  if (!stream) {
    const MediaStreamCtor = (win as unknown as { MediaStream?: typeof MediaStream }).MediaStream || MediaStream;
    stream = new MediaStreamCtor();
    note = "Ingen kamera/mikrofon hittades. Ansluter utan lokal media (du kan ta emot och dela skärm).";
  }

  console.log("[webrtc-room] Tracks:", "audio=", stream.getAudioTracks().map((t) => t.label), "video=", stream.getVideoTracks().map((t) => t.label));
  return { stream, note };
}

export async function enumerateMediaDevices(win: AppWindow): Promise<{ mics: MediaDeviceInfo[]; cams: MediaDeviceInfo[]; speakers: MediaDeviceInfo[] }> {
  const nav = win.navigator as Navigator & { mediaDevices?: MediaDevices };
  if (!nav.mediaDevices?.enumerateDevices) return { mics: [], cams: [], speakers: [] };
  try {
    const devices = await nav.mediaDevices.enumerateDevices();
    return {
      mics: devices.filter((d) => d.kind === "audioinput"),
      cams: devices.filter((d) => d.kind === "videoinput"),
      speakers: devices.filter((d) => d.kind === "audiooutput"),
    };
  } catch {
    return { mics: [], cams: [], speakers: [] };
  }
}

export async function replaceVideoTrackByDevice(state: CallState, deviceId: string, win: AppWindow): Promise<MediaStreamTrack> {
  const nav = win.navigator as Navigator & { mediaDevices?: MediaDevices };
  if (!nav.mediaDevices?.getUserMedia) throw new Error("Kunde inte byta kamera: getUserMedia saknas.");
  const newStream = await nav.mediaDevices.getUserMedia({ video: { ...LOCAL_VIDEO_CONSTRAINTS, deviceId: { exact: deviceId } }, audio: false });
  const newTrack = newStream.getVideoTracks()[0];
  if (!newTrack) { stopStream(newStream); throw new Error("Ingen videospår från vald kamera."); }
  const localStream = state.localStream;
  if (!localStream) { stopStream(newStream); throw new Error("Ingen lokal stream."); }
  const oldTrack = localStream.getVideoTracks()[0];
  newTrack.enabled = oldTrack ? oldTrack.enabled : true;
  if (oldTrack) { localStream.removeTrack(oldTrack); try { oldTrack.stop(); } catch { /* ignore */ } }
  localStream.addTrack(newTrack);
  for (const t of newStream.getTracks()) { if (t !== newTrack) { try { t.stop(); } catch { /* ignore */ } } }

  for (const [peerId, p] of state.participants.entries()) {
    const pc = getPeerConnection(p.mediaConn);
    if (!pc) continue;
    const sender = pc.getSenders().find((s) => s.track?.kind === "video");
    if (sender) {
      try { await sender.replaceTrack(newTrack); } catch (err) { console.warn("[webrtc-room] replaceTrack video failed for", peerId, err); }
    } else {
      // Audio-only session started earlier: renegotiate by placing a fresh camera call.
      try {
        closeMediaConn(p.mediaConn);
        p.mediaConn = null;
        if (state.opts) placeCameraCall(state, state.opts, peerId);
      } catch (err) { console.warn("[webrtc-room] camera renegotiation failed for", peerId, err); }
    }
  }
  return newTrack;
}

export async function replaceAudioTrackByDevice(state: CallState, deviceId: string, win: AppWindow): Promise<MediaStreamTrack> {
  const nav = win.navigator as Navigator & { mediaDevices?: MediaDevices };
  if (!nav.mediaDevices?.getUserMedia) throw new Error("Kunde inte byta mikrofon: getUserMedia saknas.");
  const newStream = await nav.mediaDevices.getUserMedia({
    audio: buildVoiceIsolationAudioConstraints(deviceId),
    video: false,
  });
  const newRawTrack = newStream.getAudioTracks()[0];
  if (!newRawTrack) { stopStream(newStream); throw new Error("Ingen ljudspår från vald mikrofon."); }
  const localStream = state.localStream;
  if (!localStream) { stopStream(newStream); throw new Error("Ingen lokal stream."); }

  const previousActive = getActiveLocalAudioTrack(state);
  const previousRaw = state.rawAudioTrack;
  const wasEnabled = previousActive?.enabled ?? previousRaw?.enabled ?? true;
  newRawTrack.enabled = wasEnabled;

  // Tear down the old graph before switching raw tracks so its AudioContext is
  // closed exactly once and no stale destination track keeps running.
  disposeVoiceIsolation(state);
  if (previousActive) {
    try { localStream.removeTrack(previousActive); } catch { /* ignore */ }
    if (previousActive !== previousRaw) { try { previousActive.stop(); } catch { /* ignore */ } }
  }
  if (previousRaw && previousRaw !== newRawTrack) { try { previousRaw.stop(); } catch { /* ignore */ } }

  const outgoing = createOutgoingAudioTrack(state, newRawTrack) || newRawTrack;
  outgoing.enabled = wasEnabled;
  if (outgoing !== newRawTrack) {
    try { localStream.addTrack(outgoing); } catch { /* ignore */ }
  } else {
    try { localStream.addTrack(newRawTrack); } catch { /* ignore */ }
  }
  await replaceAudioTrackForSenders(state, outgoing);

  for (const t of newStream.getTracks()) {
    if (t !== newRawTrack) { try { t.stop(); } catch { /* ignore */ } }
  }
  return outgoing;
}

export async function getDisplayMediaStream(win: AppWindow, state: CallState): Promise<MediaStream> {
  const nav = win.navigator as Navigator & {
    mediaDevices?: MediaDevices & {
      getDisplayMedia?: (constraints?: DisplayMediaStreamOptions) => Promise<MediaStream>;
    };
  };

  const ensureVideoTrack = (stream: MediaStream, message: string): MediaStream => {
    if (stream.getVideoTracks().length > 0) return stream;
    stopStream(stream);
    throw new Error(message);
  };

  // Capture is unconstrained (source resolution); the selected screen quality
  // preset is applied afterwards via applyConstraints + sender setParameters.
  const applySelectedScreenQuality = (stream: MediaStream): MediaStream => {
    const track = stream.getVideoTracks()[0];
    if (!track) return stream;
    const preset = state.screenQualityPreset;
    void track.applyConstraints(presetToVideoConstraints(preset)).catch(() => {});
    capTrackSendersBitrate(state, track, computeOutgoingBitrateBps(preset.maxHeight));
    return stream;
  };

  const grabDesktopCapture = async (): Promise<MediaStream> => {
    if (!nav.mediaDevices || typeof nav.mediaDevices.getUserMedia !== "function") {
      throw new Error("getUserMedia saknas för desktop-capture.");
    }
    // Legacy Chromium desktop capture (chromeMediaSource). Useful in embedded
    // WebViews where the PipeWire portal backend fails after startup.
    const constraints = {
      video: { mandatory: { chromeMediaSource: "desktop" } },
      audio: false,
    } as unknown as MediaStreamConstraints;
    return ensureVideoTrack(await nav.mediaDevices.getUserMedia(constraints), "Desktop-capture returnerade ingen videospår.");
  };

  if (!nav.mediaDevices || typeof nav.mediaDevices.getDisplayMedia !== "function") {
    try {
      return applySelectedScreenQuality(await grabDesktopCapture());
    } catch (err) {
      const e = err as { name?: string; message?: string } | null;
      throw new Error(`${e?.name || "NotSupportedError"}: ${e?.message || "getDisplayMedia stöds inte i denna webbläsare. Använd en modern webbläsare över HTTPS och kontrollera att PipeWire/portal är aktivt."}`);
    }
  }

  const grab = async (constraints: DisplayMediaStreamOptions): Promise<MediaStream> => {
    const stream = await nav.mediaDevices!.getDisplayMedia!(constraints);
    return ensureVideoTrack(stream, "getDisplayMedia returnerade ingen videospår.");
  };

  const errorParts = (err: unknown): { name: string; message: string } => {
    const e = err as { name?: string; message?: string } | null;
    return { name: e?.name || "Error", message: e?.message || String(err) };
  };

  try {
    return applySelectedScreenQuality(await grab({ video: true, audio: false }));
  } catch (err) {
    const first = errorParts(err);
    // NotAllowedError = the user explicitly cancelled the picker: never retry.
    if (!isDesktopCaptureFallbackError(first.name)) {
      console.error("[webrtc-room] Skärmdelning misslyckades:", err);
      throw new Error(`${first.name}: ${first.message}`);
    }

    // Wayland: the portal was dismissed or PipeWire failed after startup.
    // Try the legacy desktop-capture path immediately.
    console.warn("[webrtc-room] getDisplayMedia misslyckades, försöker CEF desktop-capture:", err);
    try {
      return applySelectedScreenQuality(await grabDesktopCapture());
    } catch (desktopErr) {
      console.warn("[webrtc-room] CEF desktop-capture misslyckades, försöker getDisplayMedia igen:", desktopErr);
    }

    try {
      return applySelectedScreenQuality(await grab({ video: true, audio: false }));
    } catch (err2) {
      const second = errorParts(err2);
      console.error("[webrtc-room] Skärmdelning misslyckades:", err2);
      throw new Error(`${second.name}: ${second.message}`);
    }
  }
}

export async function startScreenShare(state: CallState, win: AppWindow): Promise<MediaStream | null> {
  if (state.screenStream) return state.screenStream;
  const screenStream = await getDisplayMediaStream(win, state);
  const track = screenStream.getVideoTracks()[0];
  if (!track) {
    stopStream(screenStream);
    return null;
  }
  for (const t of screenStream.getTracks()) {
    if (t.id !== track.id) { try { t.stop(); } catch { /* ignore */ } }
  }
  state.screenStream = screenStream;
  isScreenSharing = true;
  state.emit({ type: "local-screen", stream: screenStream });

  const opts: JoinRoomOptions = { roomId: state.roomId, win, displayName: state.localDisplayName, onEvent: state.emit };
  for (const [, p] of state.participants.entries()) {
    const connected = !!(p.dataConn || p.coordConn || p.mediaConn || (p.peerId === state.coordinatorLocalId && state.coordinatorConn));
    if (!connected) continue;
    if (!p.screenConn) placeScreenCall(state, opts, p.peerId);
  }
  broadcastScreenState(state, true);

  track.onended = () => {
    void stopScreenShare(state).catch((err) => {
      console.warn("[webrtc-room] Kunde inte stoppa skärmdelning efter onended:", err);
    });
  };

  return screenStream;
}

export async function stopScreenShare(state: CallState): Promise<void> {
  if (!state.screenStream) return;
  const stream = state.screenStream;
  state.screenStream = null;
  isScreenSharing = false;
  stopStream(stream);

  for (const p of state.participants.values()) {
    if (p.screenConn) {
      closeMediaConn(p.screenConn);
      p.screenConn = null;
    }
  }
  broadcastScreenState(state, false);
  state.emit({ type: "local-screen", stream: null });
}

export function hangupCall(state: CallState): void {
  state.intentionalHangup = true;
  if (state.takeoverTimer != null) {
    try { clearTimeout(state.takeoverTimer as unknown as number); } catch { /* ignore */ }
    state.takeoverTimer = null;
  }
  try {
    const myId = state.localPeer?.id;
    const conns = new Set<DataConnection>();
    for (const p of state.participants.values()) {
      if (p.dataConn?.open) conns.add(p.dataConn);
      if (p.coordConn?.open) conns.add(p.coordConn);
    }
    if (state.coordinatorConn?.open) conns.add(state.coordinatorConn);
    for (const conn of conns) {
      safeSend(conn, { type: "peer-left", peerId: myId });
      safeSend(conn, { type: "leave", peerId: myId });
      safeSend(conn, { type: "screen-stop", peerId: myId });
    }
  } catch (err) {
    console.warn("[webrtc-room] Fel vid leave-broadcast:", err);
  } finally {
    try {
      for (const peerId of Array.from(state.participants.keys())) {
        removeParticipant(state, peerId);
      }
    } catch { /* ignore */ }

    disposeVoiceIsolation(state);
    try { if (state.rawAudioTrack) state.rawAudioTrack.stop(); } catch { /* ignore */ }
    state.rawAudioTrack = null;
    try { stopStream(state.screenStream); } catch { /* ignore */ }
    state.screenStream = null;
    try { stopStream(state.localStream); } catch { /* ignore */ }
    state.localStream = null;

    try { closeDataConn(state.coordinatorConn); } catch { /* ignore */ }
    state.coordinatorConn = null;
    state.coordinatorLocalId = null;

    if (state.coordinatorPeer) { try { state.coordinatorPeer.destroy(); } catch { /* ignore */ } state.coordinatorPeer = null; }
    if (state.localPeer) { try { state.localPeer.destroy(); } catch { /* ignore */ } state.localPeer = null; }
    state.isCoordinator = false;
    state.participants.clear();
    state.seenChatIds.clear();
    activeRoomId = null;
    isInCall = false;
    isScreenSharing = false;
  }
}

export function hangUp(state: CallState): void {
  hangupCall(state);
}

export async function joinRoom(opts: JoinRoomOptions): Promise<CallState> {
  const mode = opts.mode ?? "host-or-join";
  if (!isValidRoomId(opts.roomId)) throw new Error("Ogiltigt rum-ID.");
  const localDisplayName = opts.displayName || getDisplayNameFallback();
  const state: CallState = {
    roomId: opts.roomId,
    localPeer: null,
    coordinatorPeer: null,
    coordinatorConn: null,
    coordinatorLocalId: null,
    isCoordinator: false,
    localStream: null,
    screenStream: null,
    participants: new Map(),
    mediaNote: "",
    localDisplayName,
    emit: opts.onEvent,
    intentionalHangup: false,
    takeoverTimer: null,
    rawAudioTrack: null,
    voiceIsolation: null,
    voiceIsolationEnabled: readVoiceIsolationPreference(opts.win),
    seenChatIds: new Set<string>(),
    screenQualityPreset: SCREEN_QUALITY_PRESETS[0],
  } as CallState;
  state.opts = opts;
  opts.onStateCreated?.(state);
  activeRoomId = opts.roomId;
  isInCall = true;

  opts.onEvent({ type: "status", message: "Startar lokal kamera/mikrofon..." });
  try {
    const { stream, note } = await getLocalMedia(opts.win);
    state.localStream = stream;
    state.mediaNote = note;
    const rawAudio = stream.getAudioTracks()[0] || null;
    if (rawAudio) {
      const outgoing = createOutgoingAudioTrack(state, rawAudio);
      if (outgoing && outgoing !== rawAudio) {
        const rawEnabled = rawAudio.enabled;
        outgoing.enabled = rawEnabled;
        try { stream.removeTrack(rawAudio); } catch { /* ignore */ }
        try { stream.addTrack(outgoing); } catch { /* ignore */ }
      }
    }
    opts.onEvent({ type: "local-stream", stream });
    if (note) opts.onEvent({ type: "media-note", message: note });
  } catch (err) {
    // Keep join flow recoverable; proceed without local media.
    const msg = err instanceof Error ? err.message : String(err);
    state.mediaNote = `Ingen lokal media: ${msg}`;
    opts.onEvent({ type: "media-note", message: state.mediaNote });
  }

  opts.onEvent({ type: "status", message: `Ansluter till rum ${opts.roomId}...${state.mediaNote ? " " + state.mediaNote : ""}` });
  const localPeer = createPeer(undefined);
  state.localPeer = localPeer;

  localPeer.on("call", (incoming: MediaConnection) => {
    if (state.intentionalHangup) { try { incoming.close(); } catch { /* ignore */ } return; }
    const remotePeerId = incoming.peer;
    const kind = metadataKind(incoming.metadata);
    const name = (incoming.metadata as { displayName?: string } | undefined)?.displayName;
    ensureParticipant(state, remotePeerId, name);
    try {
      if (kind === "screen") {
        incoming.answer();
        setupScreenMediaConn(state, opts, incoming, false);
      } else {
        if (state.localStream) incoming.answer(state.localStream);
        else incoming.answer();
        setupCameraMediaConn(state, opts, incoming);
      }
    } catch (err) {
      console.warn("[webrtc-room] Kunde inte svara på samtal:", err);
    }
  });

  localPeer.on("connection", (conn: DataConnection) => {
    setupDataConn(state, opts, conn);
  });

  localPeer.on("error", (err: Error & { type?: string }) => {
    console.error("[webrtc-room] Peer-fel:", err);
    opts.onEvent({ type: "status", message: `Peer-fel: ${err.message}`, isError: true });
  });

  localPeer.on("disconnected", () => {
    if (state.intentionalHangup) return;
    opts.onEvent({ type: "status", message: "Frånkopplad från signalservern. Försöker återansluta..." });
    try { localPeer.reconnect(); } catch { /* ignore */ }
  });

  try {
    await waitForOpen(localPeer, 10000);
  } catch (err) {
    hangupCall(state);
    throw err;
  }
  opts.onEvent({ type: "status", message: `Ansluten som ${state.localDisplayName}. Går med i rum ${opts.roomId}...${state.mediaNote ? " " + state.mediaNote : ""}` });

  try {
    const coordinatorId = getCoordinatorId(opts.roomId);
    if (mode === "join") {
      // Do not claim coordinator ID for joins. Guest-connect only with timeout.
      await connectToCoordinator(state, opts, coordinatorId, 2500);
      const start = Date.now();
      while (Date.now() - start < 2500) {
        if (state.coordinatorConn?.open) break;
        await new Promise<void>((r) => opts.win.setTimeout(() => r(), 150));
      }
      if (!state.coordinatorConn || !state.coordinatorConn.open) {
        throw new Error("Samtalet avslutat eller hittades inte.");
      }
    } else {
      await becomeCoordinator(state, opts, coordinatorId, true);
    }

    opts.onEvent({ type: "status", message: `I rum ${opts.roomId}. Väntar på deltagare...${state.mediaNote ? " " + state.mediaNote : ""}` });
    return state;
  } catch (err) {
    // Ensure no leaked peers/media when join/start fails (dead room / timeout / error).
    hangupCall(state);
    throw err;
  }
}


