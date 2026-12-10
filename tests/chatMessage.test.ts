import { describe, expect, test } from "bun:test";
import {
  CHAT_MESSAGE_TYPE,
  MAX_CHAT_NAME_LENGTH,
  MAX_CHAT_TEXT_LENGTH,
  authorLabel,
  createChatMessage,
  createChatMessageId,
  formatChatTime,
  isValidChatId,
  isValidChatPeerId,
  parseChatMessage,
  sanitizeChatName,
  sanitizeChatText,
} from "../frontend/chatMessage";

describe("chat text sanitization", () => {
  test("strips control characters, normalizes whitespace and trims", () => {
    expect(sanitizeChatText("  hej\u0000  på\u0007 dig  ")).toBe("hej på dig");
    expect(sanitizeChatText("rad1\nrad2\trad3")).toBe("rad1 rad2 rad3");
    expect(sanitizeChatText("\u0000\u0001\u007f")).toBeNull();
  });

  test("caps text at the 500 character limit after trimming", () => {
    const long = "a".repeat(MAX_CHAT_TEXT_LENGTH + 120);
    const clean = sanitizeChatText(long);
    expect(clean).not.toBeNull();
    expect(clean!.length).toBe(MAX_CHAT_TEXT_LENGTH);
  });

  test("rejects non-string and empty input", () => {
    expect(sanitizeChatText(undefined)).toBeNull();
    expect(sanitizeChatText(null)).toBeNull();
    expect(sanitizeChatText(42)).toBeNull();
    expect(sanitizeChatText("")).toBeNull();
    expect(sanitizeChatText("   ")).toBeNull();
  });

  test("display names are capped and fall back to a safe label", () => {
    expect(sanitizeChatName("Alice")).toBe("Alice");
    expect(sanitizeChatName("   ")).toBe("Okänd");
    expect(sanitizeChatName(42, "Gäst")).toBe("Gäst");
    expect(sanitizeChatName("x".repeat(80)).length).toBe(MAX_CHAT_NAME_LENGTH);
  });
});

describe("chat id and peer id validation", () => {
  test("accepts one to eighty safe id characters only", () => {
    expect(isValidChatId("abcDEF0123:_-")).toBe(true);
    expect(isValidChatId("")).toBe(false);
    expect(isValidChatId("a".repeat(81))).toBe(false);
    expect(isValidChatId("bad space")).toBe(false);
    expect(isValidChatId("<script>")).toBe(false);
    expect(isValidChatId(123)).toBe(false);
  });

  test("peer ids allow up to 128 safe characters", () => {
    expect(isValidChatPeerId("peer-1:abc_XYZ")).toBe(true);
    expect(isValidChatPeerId("a".repeat(128))).toBe(true);
    expect(isValidChatPeerId("a".repeat(129))).toBe(false);
    expect(isValidChatPeerId(null)).toBe(false);
  });

  test("generated ids are deterministic with injected bytes and unique otherwise", () => {
    expect(createChatMessageId(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0, 1, 2, 3]))).toBe("deadbeef00010203");
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) ids.add(createChatMessageId());
    expect(ids.size).toBe(100);
  });
});

describe("createChatMessage", () => {
  test("produces a valid packet with the requested timestamp and id", () => {
    const message = createChatMessage(
      { text: "  hej  ", senderId: "peer-1", senderName: "Alice" },
      1_700_000_000_000,
      "msg_1"
    );
    expect(message).toEqual({
      type: CHAT_MESSAGE_TYPE,
      id: "msg_1",
      senderId: "peer-1",
      senderName: "Alice",
      text: "hej",
      timestamp: 1_700_000_000_000,
    });
  });

  test("returns null for empty text and falls back for bad sender data", () => {
    expect(createChatMessage({ text: "   ", senderId: "p", senderName: "n" })).toBeNull();
    const message = createChatMessage({ text: "hej", senderId: "bad id", senderName: "bad\nname" }, 10);
    expect(message?.senderId).toBe("local");
    expect(message?.senderName).toBe("bad name");
    expect(Number.isInteger(message?.timestamp)).toBe(true);
  });
});

describe("parseChatMessage security", () => {
  const base = {
    type: CHAT_MESSAGE_TYPE as typeof CHAT_MESSAGE_TYPE,
    id: "msg-1",
    senderId: "peer-1",
    senderName: "Alice",
    text: "hej",
    timestamp: 1_700_000_000_123,
  };

  test("accepts a well-formed packet from its owner", () => {
    expect(parseChatMessage({ ...base }, "peer-1")).toEqual(base);
  });

  test("rejects malformed types, missing ids and empty text", () => {
    expect(parseChatMessage(null, "peer-1")).toBeNull();
    expect(parseChatMessage("chat", "peer-1")).toBeNull();
    expect(parseChatMessage({ ...base, type: "other" }, "peer-1")).toBeNull();
    expect(parseChatMessage({ ...base, id: "" }, "peer-1")).toBeNull();
    expect(parseChatMessage({ ...base, id: "bad id" }, "peer-1")).toBeNull();
    expect(parseChatMessage({ ...base, text: "  " }, "peer-1")).toBeNull();
    expect(parseChatMessage({ ...base, text: 7 }, "peer-1")).toBeNull();
  });

  test("prevents impersonation by pinning senderId to the DataConnection peer", () => {
    const spoofed = parseChatMessage({ ...base, senderId: "peer-2", senderName: "Mallory" }, "peer-1");
    expect(spoofed?.senderId).toBe("peer-1");
    expect(spoofed?.senderName).toBe("Mallory");
  });

  test("trusted coordinator relay preserves the original sender", () => {
    const relayed = parseChatMessage(
      { ...base, senderId: "peer-2", senderName: "Bob", relayed: true },
      "coordinator",
      1_700_000_000_000,
      true
    );
    expect(relayed?.senderId).toBe("peer-2");
    expect(relayed?.senderName).toBe("Bob");
  });

  test("untrusted peers cannot use the relay flag to impersonate", () => {
    const spoofed = parseChatMessage(
      { ...base, senderId: "peer-2", relayed: true },
      "peer-1",
      1_700_000_000_000,
      false
    );
    expect(spoofed?.senderId).toBe("peer-1");
  });

  test("trusted coordinator still pins when the relay flag is absent", () => {
    const spoofed = parseChatMessage(
      { ...base, senderId: "peer-2" },
      "coordinator",
      1_700_000_000_000,
      true
    );
    expect(spoofed?.senderId).toBe("coordinator");
  });

  test("sanitizes text, name and invalid timestamp", () => {
    const parsed = parseChatMessage(
      { ...base, text: "hej\u0000\ndär", senderName: "A\u0007lice", timestamp: -5 },
      "peer-1",
      999
    );
    expect(parsed?.text).toBe("hej där");
    expect(parsed?.senderName).toBe("A lice");
    expect(parsed?.timestamp).toBe(999);
  });

  test("caps oversized text instead of rejecting it", () => {
    const parsed = parseChatMessage({ ...base, text: "a".repeat(900) }, "peer-1");
    expect(parsed?.text.length).toBe(MAX_CHAT_TEXT_LENGTH);
  });
});

describe("chat display helpers", () => {
  test("formatChatTime returns HH:MM or empty for invalid input", () => {
    const date = new Date(2024, 0, 2, 9, 5, 0);
    expect(formatChatTime(date.getTime())).toBe("09:05");
    expect(formatChatTime(Number.NaN)).toBe("");
  });

  test("authorLabel marks only the local participant", () => {
    const message = { senderId: "peer-1", senderName: "Alice" };
    expect(authorLabel(message, "peer-1")).toBe("Alice (du)");
    expect(authorLabel(message, "peer-2")).toBe("Alice");
    expect(authorLabel(message, null)).toBe("Alice");
  });
});
