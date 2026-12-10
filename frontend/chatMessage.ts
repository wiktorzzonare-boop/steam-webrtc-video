/**
 * In-room chat packets sent over PeerJS DataChannels.
 *
 * Packets are deliberately small and strictly validated on receipt:
 *   { type: "chat-message", id, senderId, senderName, text, timestamp }
 *
 * Text is stripped of control characters, whitespace-normalised and capped at
 * MAX_CHAT_TEXT_LENGTH. UI code must render `text`/`senderName` via textContent
 * only (never innerHTML).
 */

export const CHAT_MESSAGE_TYPE = "chat-message";
export const MAX_CHAT_TEXT_LENGTH = 500;
export const MAX_CHAT_NAME_LENGTH = 32;

export interface ChatMessage {
  type: typeof CHAT_MESSAGE_TYPE;
  id: string;
  senderId: string;
  senderName: string;
  text: string;
  timestamp: number;
}

const CONTROL_AND_WHITESPACE = /[\u0000-\u001f\u007f]+/g;

function cleanString(raw: unknown, maxLength: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(CONTROL_AND_WHITESPACE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength)
    .trim();
}

export function sanitizeChatText(raw: unknown): string | null {
  const text = cleanString(raw, MAX_CHAT_TEXT_LENGTH);
  return text.length > 0 ? text : null;
}

export function sanitizeChatName(raw: unknown, fallback = "Okänd"): string {
  return cleanString(raw, MAX_CHAT_NAME_LENGTH) || fallback;
}

export function isValidChatId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[a-zA-Z0-9:_-]{1,80}$/.test(raw);
}

export function isValidChatPeerId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[a-zA-Z0-9:_-]{1,128}$/.test(raw);
}

export function createChatMessageId(randomBytes?: Uint8Array): string {
  const bytes = randomBytes ?? (() => {
    const c = (globalThis as unknown as { crypto?: Crypto }).crypto;
    if (c?.getRandomValues) {
      const b = new Uint8Array(8);
      c.getRandomValues(b);
      return b;
    }
    const b = new Uint8Array(8);
    for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
    return b;
  })();
  return Array.from(bytes.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface CreateChatMessageInput {
  text: unknown;
  senderId: unknown;
  senderName: unknown;
}

export function createChatMessage(
  input: CreateChatMessageInput,
  timestamp = Date.now(),
  id?: string
): ChatMessage | null {
  const text = sanitizeChatText(input.text);
  if (!text) return null;
  const senderId = isValidChatPeerId(input.senderId) ? input.senderId : "local";
  const senderName = sanitizeChatName(input.senderName, senderId);
  const messageId = isValidChatId(id) ? id : createChatMessageId();
  const ts = Number.isFinite(timestamp) && timestamp > 0 ? Math.floor(timestamp) : Date.now();
  return { type: CHAT_MESSAGE_TYPE, id: messageId, senderId, senderName, text, timestamp: ts };
}

/**
 * Validates an untrusted DataChannel payload. Returns null for anything that is
 * not a well-formed chat message. senderId falls back to the authenticated
 * DataConnection peer id when the packet omits/forges an invalid value.
 *
 * `trustedRelayer` must only be true when `fromPeerId` is the room's canonical
 * coordinator. A coordinator relays chat for guests that have no direct mesh
 * connection, and is allowed to preserve the original `senderId` (marked with
 * `relayed: true`). Every other sender stays pinned to its DataConnection id.
 */
export function parseChatMessage(
  raw: unknown,
  fromPeerId: string,
  now = Date.now(),
  trustedRelayer = false
): ChatMessage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== CHAT_MESSAGE_TYPE) return null;
  if (!isValidChatId(msg.id)) return null;
  const text = sanitizeChatText(msg.text);
  if (!text) return null;
  const fallbackSender = isValidChatPeerId(fromPeerId) ? fromPeerId : "peer";
  const claimedSender = isValidChatPeerId(msg.senderId) ? msg.senderId : fallbackSender;
  // Only trust the packet sender id when it matches the DataConnection it came
  // from, or when the trusted coordinator is relaying on behalf of another peer.
  // This prevents one participant impersonating another.
  const acceptClaimed =
    claimedSender === fallbackSender || (trustedRelayer && msg.relayed === true);
  const senderId = acceptClaimed ? claimedSender : fallbackSender;
  const senderName = sanitizeChatName(msg.senderName, senderId);
  const timestamp = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp) && msg.timestamp > 0
    ? Math.floor(msg.timestamp)
    : now;
  return { type: CHAT_MESSAGE_TYPE, id: msg.id, senderId, senderName, text, timestamp };
}

/** HH:MM in the viewer's local time zone, or "" for invalid timestamps. */
export function formatChatTime(timestamp: number): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Display name for a chat row, marking the local participant as "(du)". */
export function authorLabel(message: Pick<ChatMessage, "senderId" | "senderName">, localPeerId?: string | null): string {
  return localPeerId && message.senderId === localPeerId ? `${message.senderName} (du)` : message.senderName;
}
