import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WEB_CLIENT_BASE_URL,
  INVITE_PREFIX,
  OVERLAY_MIN_HEIGHT,
  OVERLAY_MIN_WIDTH,
  PEER_ID_PREFIX,
  avatarHueForName,
  buildInviteMessage,
  clampOverlayGeometry,
  computeGridLayout,
  computeParticipantList,
  createRoomId,
  extractInviteRoomId,
  getDisplayInitials,
  getKnownPeerIdsPure,
  isDesktopCaptureFallbackError,
  isInviteExpired,
  isValidRoomId,
  normalizeWebClientBaseUrl,
  shouldInitiatePeerConnection,
  shouldTakeOverCoordinatorPure,
  type ParticipantLike,
} from "../src/roomLogic";

describe("cryptographic room IDs", () => {
  test("createRoomId generates a valid 16-char hex id (64 bits of entropy)", () => {
    const id = createRoomId();
    expect(id.length).toBe(16);
    expect(id).toMatch(/^[a-f0-9]{16}$/);
    expect(isValidRoomId(id)).toBe(true);
  });

  test("createRoomId is deterministic for injected bytes and never repeats for random ones", () => {
    const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f, 0x11, 0x22]);
    expect(createRoomId(bytes)).toBe("deadbeef007f1122");
    const ids = new Set<string>();
    for (let i = 0; i < 200; i++) ids.add(createRoomId());
    expect(ids.size).toBe(200);
  });

  test("isValidRoomId accepts safe ids and rejects bad input", () => {
    expect(isValidRoomId("abcdEFGH12_-")).toBe(true);
    expect(isValidRoomId("a1b2c3d4e5f6")).toBe(true);
    expect(isValidRoomId("short")).toBe(false);
    expect(isValidRoomId("bad space")).toBe(false);
    expect(isValidRoomId("a".repeat(6))).toBe(true);
    expect(isValidRoomId("a".repeat(64))).toBe(true);
    expect(isValidRoomId("a".repeat(65))).toBe(false);
    expect(isValidRoomId("../etc/passwd")).toBe(false);
  });
});

describe("invite messages and expiry", () => {
  test("extractInviteRoomId parses invite text, hash URLs, and legacy query URLs", () => {
    const message = buildInviteMessage("AbCd1234EfGh12345678", DEFAULT_WEB_CLIENT_BASE_URL);
    expect(message.startsWith(INVITE_PREFIX)).toBe(true);
    expect(extractInviteRoomId(message)).toBe("AbCd1234EfGh12345678");
    // Primary hash formats.
    expect(extractInviteRoomId("https://example.com/page/#room_ABC-123")).toBe("room_ABC-123");
    expect(extractInviteRoomId("https://example.com/page#abcd1234efgh")).toBe("abcd1234efgh");
    // Backwards-compatible query formats.
    expect(extractInviteRoomId("https://example.com/page/?room=room_ABC-123")).toBe("room_ABC-123");
    expect(extractInviteRoomId("https://example.com/?r=abcd1234efgh")).toBe("abcd1234efgh");
    expect(extractInviteRoomId("no invite here")).toBeNull();
    expect(extractInviteRoomId(`${INVITE_PREFIX} (Rum: short)`)).toBeNull();
    expect(extractInviteRoomId("https://example.com/#short")).toBeNull();
  });

  test("buildInviteMessage produces the compact hash-based format", () => {
    const msg = buildInviteMessage("AbCd1234EfGh12345678", "https://example.com/base");
    expect(msg).toBe(`${INVITE_PREFIX} Videosamtal (Rum: AbCd1234EfGh12345678) | https://example.com/base/#AbCd1234EfGh12345678`);
    // Trailing slashes in the base URL must not produce a double slash.
    const msg2 = buildInviteMessage("AbCd1234EfGh12345678", "https://example.com/base///");
    expect(msg2).toContain("| https://example.com/base/#AbCd1234EfGh12345678");
    expect(msg2).not.toContain("base//");
  });

  test("normalizeWebClientBaseUrl accepts HTTPS/localhost and rejects bad values", () => {
    expect(normalizeWebClientBaseUrl("https://example.com/call")).toBe("https://example.com/call");
    expect(normalizeWebClientBaseUrl("https://example.com/call/")).toBe("https://example.com/call/");
    expect(normalizeWebClientBaseUrl("http://localhost:8080/")).toBe("http://localhost:8080/");
    expect(normalizeWebClientBaseUrl("http://example.com/call")).toBe("");
    expect(normalizeWebClientBaseUrl("")).toBe("");
    expect(normalizeWebClientBaseUrl("not a url")).toBe("");
    // The shipped default is the GitHub Pages guest URL so invites work out of
    // the box; normalizeWebClientBaseUrl itself stays a pure validator.
    expect(DEFAULT_WEB_CLIENT_BASE_URL).toBe("https://wiktorzzonare-boop.github.io/steam-webrtc-video/");
  });

  test("unconfigured web base URL produces a Steam-only invite", () => {
    const msg = buildInviteMessage("AbCd1234EfGh12345678", "");
    expect(msg).toBe(`${INVITE_PREFIX} Videosamtal (Rum: AbCd1234EfGh12345678)`);
    expect(msg).not.toContain("|");
  });

  test("invalid web base URLs fall back to a Steam-only invite", () => {
    expect(buildInviteMessage("AbCd1234EfGh12345678", "not a url")).toBe(`${INVITE_PREFIX} Videosamtal (Rum: AbCd1234EfGh12345678)`);
    expect(buildInviteMessage("AbCd1234EfGh12345678", "http://insecure.example.com")).toBe(`${INVITE_PREFIX} Videosamtal (Rum: AbCd1234EfGh12345678)`);
    expect(buildInviteMessage("AbCd1234EfGh12345678", "   ")).toBe(`${INVITE_PREFIX} Videosamtal (Rum: AbCd1234EfGh12345678)`);
  });

  test("isInviteExpired handles previous day, 15 minute threshold and unknown age", () => {
    expect(isInviteExpired(null, false)).toBe(false);
    expect(isInviteExpired(14 * 60 * 1000, false)).toBe(false);
    expect(isInviteExpired(16 * 60 * 1000, false)).toBe(true);
    expect(isInviteExpired(0, true)).toBe(true);
    expect(isInviteExpired(60_000, false, 30_000)).toBe(true);
  });
});

describe("desktop-capture fallback classification", () => {
  test("retries only on transient capture errors", () => {
    expect(isDesktopCaptureFallbackError("NotReadableError")).toBe(true);
    expect(isDesktopCaptureFallbackError("AbortError")).toBe(true);
    expect(isDesktopCaptureFallbackError("OverconstrainedError")).toBe(true);
    expect(isDesktopCaptureFallbackError("NotAllowedError")).toBe(false);
    expect(isDesktopCaptureFallbackError("NotSupportedError")).toBe(false);
    expect(isDesktopCaptureFallbackError("")).toBe(false);
    expect(isDesktopCaptureFallbackError(null)).toBe(false);
    expect(isDesktopCaptureFallbackError(undefined)).toBe(false);
  });
});

describe("participant list and coordinator election", () => {
  test("computeParticipantList dedupes local and remote peers", () => {
    const participants: ParticipantLike[] = [
      { peerId: "peer-a", displayName: "Alice" },
      { peerId: "peer-b" },
      { peerId: "peer-a", displayName: "Alice Again" },
    ];
    const list = computeParticipantList("local", "Me", participants);
    expect(list.map((p) => p.peerId)).toEqual(["local", "peer-a", "peer-b"]);
    expect(list[2].displayName).toBe("peer-b");
  });

  test("peer join/leave transitions keep a stable sorted roster", () => {
    const room = "abc123abc123";
    const coordinator = `${PEER_ID_PREFIX}${room}`;
    // Join-request: only local is present.
    let ids = getKnownPeerIdsPure("peer-a", [], room);
    expect(ids).toEqual(["peer-a"]);
    // peer-joined events accumulate known ids (coordinator id never counts).
    ids = getKnownPeerIdsPure("peer-a", ["peer-b", "peer-c", coordinator], room);
    expect(ids).toEqual(["peer-a", "peer-b", "peer-c"]);
    // peer-left removes the peer and keeps deterministic ordering.
    ids = getKnownPeerIdsPure("peer-b", ["peer-b", "peer-c"], room);
    expect(ids).toEqual(["peer-b", "peer-c"]);
    // Empty room has no election candidates.
    expect(getKnownPeerIdsPure("peer-a", [], room)).toEqual(["peer-a"]);
  });

  test("coordinator takeover picks the lowest remaining peer", () => {
    const room = "abc123abc123";
    expect(shouldTakeOverCoordinatorPure({
      isCoordinator: false, hasCoordinatorPeer: false, intentionalHangup: false,
      localPeerId: "a", participantIds: ["b", "a", "c"], roomId: room,
    })).toBe(true);
    expect(shouldTakeOverCoordinatorPure({
      isCoordinator: false, hasCoordinatorPeer: false, intentionalHangup: false,
      localPeerId: "b", participantIds: ["b", "a", "c"], roomId: room,
    })).toBe(false);
    expect(shouldTakeOverCoordinatorPure({
      isCoordinator: false, hasCoordinatorPeer: false, intentionalHangup: false,
      localPeerId: "a", participantIds: ["a"], roomId: room,
    })).toBe(false);
    expect(shouldTakeOverCoordinatorPure({
      isCoordinator: true, hasCoordinatorPeer: true, intentionalHangup: false,
      localPeerId: "a", participantIds: ["a", "b"], roomId: room,
    })).toBe(false);
    expect(shouldTakeOverCoordinatorPure({
      isCoordinator: false, hasCoordinatorPeer: false, intentionalHangup: true,
      localPeerId: "a", participantIds: ["a", "b"], roomId: room,
    })).toBe(false);
  });
});

describe("responsive grid layout", () => {
  const sizes: Array<[string, number, number]> = [
    ["desktop", 1920, 1080],
    ["steam-deck", 1280, 800],
    ["narrow", 420, 900],
  ];

  for (const [label, width, height] of sizes) {
    for (let count = 1; count <= 9; count++) {
      test(`${label} ${count} tile(s) fits without overflow`, () => {
        const { columns, rows } = computeGridLayout(count, width, height);
        expect(columns).toBeGreaterThanOrEqual(1);
        expect(rows).toBeGreaterThanOrEqual(1);
        expect(columns * rows).toBeGreaterThanOrEqual(count);
        expect(rows).toBe(Math.ceil(count / columns));
        // Avoid absurdly elongated single cells.
        const cellAspect = (width / columns) / (height / rows);
        expect(cellAspect).toBeGreaterThan(0.2);
        expect(cellAspect).toBeLessThan(8);
      });
    }
  }

  test("single tile fills the stage", () => {
    expect(computeGridLayout(1, 800, 600)).toEqual({ columns: 1, rows: 1 });
    expect(computeGridLayout(1, 1280, 800)).toEqual({ columns: 1, rows: 1 });
  });

  test("two tiles are side by side when wide and stacked when tall", () => {
    expect(computeGridLayout(2, 1200, 600)).toEqual({ columns: 2, rows: 1 });
    expect(computeGridLayout(2, 420, 900)).toEqual({ columns: 1, rows: 2 });
  });

  test("3-4 tiles use a compact 2x2-ish grid", () => {
    const four = computeGridLayout(4, 1280, 800);
    expect(four.columns).toBe(2);
    expect(four.rows).toBe(2);
    const three = computeGridLayout(3, 1280, 800);
    expect(three.columns * three.rows).toBeGreaterThanOrEqual(3);
  });

  test("empty or invalid tile counts never break", () => {
    expect(computeGridLayout(0, 100, 100)).toEqual({ columns: 1, rows: 1 });
    expect(computeGridLayout(-5, 0, 0)).toEqual({ columns: 1, rows: 1 });
    expect(computeGridLayout(2.7, Number.NaN, 300).columns).toBeGreaterThanOrEqual(1);
  });
});

describe("clampOverlayGeometry", () => {
  const viewport = { width: 1280, height: 800 };

  test("minimum overlay size is 360x260", () => {
    expect(OVERLAY_MIN_WIDTH).toBe(360);
    expect(OVERLAY_MIN_HEIGHT).toBe(260);
  });

  test("enforces the minimum width and height", () => {
    const g = clampOverlayGeometry({ left: 50, top: 50, width: 100, height: 40 }, viewport);
    expect(g.width).toBe(OVERLAY_MIN_WIDTH);
    expect(g.height).toBe(OVERLAY_MIN_HEIGHT);
  });

  test("keeps valid geometry untouched", () => {
    const geom = { left: 100, top: 80, width: 640, height: 480 };
    expect(clampOverlayGeometry(geom, viewport)).toEqual(geom);
  });

  test("clamps negative position back into the viewport", () => {
    const g = clampOverlayGeometry({ left: -250, top: -90, width: 640, height: 480 }, viewport);
    expect(g.left).toBe(0);
    expect(g.top).toBe(0);
  });

  test("clamps position so the overlay never leaves the viewport on the right/bottom", () => {
    const g = clampOverlayGeometry({ left: 5000, top: 5000, width: 640, height: 480 }, viewport);
    expect(g.left).toBe(viewport.width - 640);
    expect(g.top).toBe(viewport.height - 480);
  });

  test("clamps oversized geometry to the viewport", () => {
    const g = clampOverlayGeometry({ left: 0, top: 0, width: 99999, height: 99999 }, viewport);
    expect(g.width).toBe(viewport.width);
    expect(g.height).toBe(viewport.height);
  });

  test("non-finite dimensions fall back to the minimums", () => {
    const g = clampOverlayGeometry(
      { left: Number.NaN, top: Number.POSITIVE_INFINITY, width: Number.NaN, height: Number.NaN },
      viewport
    );
    expect(g.width).toBe(OVERLAY_MIN_WIDTH);
    expect(g.height).toBe(OVERLAY_MIN_HEIGHT);
    expect(Number.isFinite(g.left)).toBe(true);
    expect(Number.isFinite(g.top)).toBe(true);
    expect(g.left).toBeGreaterThanOrEqual(0);
    expect(g.top).toBeGreaterThanOrEqual(0);
  });

  test("non-finite viewport still yields usable minimum geometry", () => {
    const g = clampOverlayGeometry({ left: 10, top: 10, width: 500, height: 400 }, { width: Number.NaN, height: 0 });
    expect(g.width).toBeGreaterThanOrEqual(OVERLAY_MIN_WIDTH);
    expect(g.height).toBeGreaterThanOrEqual(OVERLAY_MIN_HEIGHT);
    expect(Number.isFinite(g.left)).toBe(true);
    expect(Number.isFinite(g.top)).toBe(true);
  });
});

describe("deterministic mesh handshake", () => {
  test("only the lexicographically lower peer id initiates", () => {
    expect(shouldInitiatePeerConnection("aaa", "bbb")).toBe(true);
    expect(shouldInitiatePeerConnection("bbb", "aaa")).toBe(false);
    expect(shouldInitiatePeerConnection("abc", "abc")).toBe(false);
  });

  test("rejects missing ids and never self-connects", () => {
    expect(shouldInitiatePeerConnection("", "bbb")).toBe(false);
    expect(shouldInitiatePeerConnection("aaa", "")).toBe(false);
    expect(shouldInitiatePeerConnection(null, "bbb")).toBe(false);
    expect(shouldInitiatePeerConnection("aaa", undefined)).toBe(false);
    expect(shouldInitiatePeerConnection(null, null)).toBe(false);
  });
});

describe("avatar initials and deterministic color", () => {
  test("takes first and last name initials uppercase", () => {
    expect(getDisplayInitials("Anna Svensson")).toBe("AS");
    expect(getDisplayInitials("Åsa Öberg")).toBe("ÅÖ");
    expect(getDisplayInitials("anna")).toBe("AN");
    expect(getDisplayInitials("  Ada   Lovelace  ")).toBe("AL");
  });

  test("handles empty names and unicode safely", () => {
    expect(getDisplayInitials("")).toBe("?");
    expect(getDisplayInitials("   ")).toBe("?");
    expect(getDisplayInitials("😀 Test")).toBe("😀T");
  });

  test("avatarHueForName is stable and in the 0-359 range", () => {
    for (const name of ["Anna", "Bertil", "", "Åsa Öberg", "😀 Test"]) {
      const hue = avatarHueForName(name);
      expect(Number.isInteger(hue)).toBe(true);
      expect(hue).toBeGreaterThanOrEqual(0);
      expect(hue).toBeLessThan(360);
      expect(avatarHueForName(name)).toBe(hue);
    }
    expect(avatarHueForName("Anna")).not.toBe(avatarHueForName("Bertil"));
  });
});
