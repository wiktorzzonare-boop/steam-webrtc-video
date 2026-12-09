import type Peer from "peerjs";
import type { DataConnection, MediaConnection } from "peerjs";

export type StreamKind = "camera" | "screen";

export interface ParticipantInfo {
  peerId: string;
  displayName: string;
}

export interface RoomParticipant {
  peerId: string;
  displayName: string;
  stream: MediaStream | null;
  screenStream: MediaStream | null;
  mediaConn: MediaConnection | null;
  screenConn: MediaConnection | null;
  incomingScreenConn: MediaConnection | null;
  dataConn: DataConnection | null;
  audioMuted: boolean;
  videoMuted: boolean;
}

export interface CallState {
  roomId: string;
  localPeer: Peer | null;
  coordinatorPeer: Peer | null;
  coordinatorConn: DataConnection | null;
  isCoordinator: boolean;
  localStream: MediaStream | null;
  screenStream: MediaStream | null;
  participants: Map<string, RoomParticipant>;
  mediaNote: string;
  localDisplayName: string;
  emit: RoomEventHandler;
  intentionalHangup: boolean;
  takeoverTimer: number | null;
  opts?: JoinRoomOptions;
}

export interface WinContext {
  callState: CallState | null;
  observer: MutationObserver | null;
  attached: boolean;
  chatIdentifier: string;
  overlayCleanup?: (() => void) | null;
  attachedAt: number;
  suppressInviteAlertsUntil: number;
  processedInviteSigs: Set<string>;
  localDisplayNameCache: string | null;
  isJoining: boolean;
}

export type PopupWindow = Window & typeof globalThis & {
  __steamWebRTC?: WinContext;
  document: Document;
};

export interface OverlayHandle {
  root: HTMLDivElement;
  statusEl: HTMLDivElement;
  videoGrid: HTMLDivElement;
  muteBtn: HTMLButtonElement;
  cameraBtn: HTMLButtonElement;
  screenBtn: HTMLButtonElement;
  fullscreenBtn: HTMLButtonElement;
  micSelect: HTMLSelectElement;
  camSelect: HTMLSelectElement;
  speakerSelect: HTMLSelectElement;
  noticeEl: HTMLDivElement;
  destroy: () => void;
}

export type RoomEvent =
  | { type: "status"; message: string; isError?: boolean }
  | { type: "local-stream"; stream: MediaStream }
  | { type: "local-screen"; stream: MediaStream | null }
  | { type: "participants-changed" }
  | { type: "remote-stream"; peerId: string; stream: MediaStream | null; kind: StreamKind }
  | { type: "remote-left"; peerId: string }
  | { type: "media-note"; message: string }
  | { type: "closed" };

export type RoomEventHandler = (event: RoomEvent) => void;

export interface JoinRoomOptions {
  roomId: string;
  win: PopupWindow;
  displayName: string;
  mode?: "host-or-join" | "join";
  onEvent: RoomEventHandler;
  onStateCreated?: (state: CallState) => void;
}
