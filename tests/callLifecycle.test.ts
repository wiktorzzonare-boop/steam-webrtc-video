import { describe, expect, test } from "bun:test";
import {
  OVERLAY_MIN_HEIGHT,
  OVERLAY_MIN_WIDTH,
  computePopupMove,
  computePopupResize,
  isStaleCallState,
  type CallLivenessInfo,
  type ResizeMode,
} from "../frontend/roomLogic";

describe("computePopupMove (pop-out header drag)", () => {
  test("tracks the pointer 1:1 from the mousedown anchor", () => {
    // Window starts at (100, 50); pointer grabbed at (30, 20) client coords.
    const start = computePopupMove(100, 50, 30, 20, 30, 20);
    expect(start).toEqual({ screenX: 100, screenY: 50 });

    const moved = computePopupMove(100, 50, 30, 20, 130, 120);
    expect(moved).toEqual({ screenX: 200, screenY: 150 });
  });

  test("negative deltas move the window up/left", () => {
    // Pointer moves from (10,10) to (-90,-190): dx=-100, dy=-200.
    const moved = computePopupMove(500, 400, 10, 10, -90, -190);
    expect(moved).toEqual({ screenX: 400, screenY: 200 });
  });

  test("non-finite inputs fall back to safe values", () => {
    const moved = computePopupMove(NaN, undefined as unknown as number, 10, 10, NaN, 20);
    expect(moved).toEqual({ screenX: 0, screenY: 10 });
  });
});

describe("computePopupResize (pop-out window resize handles)", () => {
  const start = { left: 100, top: 100, width: 800, height: 600 };

  test("east/south-east/north-east grow width from a fixed left edge", () => {
    for (const mode of ["e", "se", "ne"] as ResizeMode[]) {
      const g = computePopupResize(start, mode, 120, 0);
      expect(g.left).toBe(100);
      expect(g.width).toBe(920);
    }
  });

  test("south/south-west/south-east grow height from a fixed top edge", () => {
    for (const mode of ["s", "se", "sw"] as ResizeMode[]) {
      const g = computePopupResize(start, mode, 0, 80);
      expect(g.top).toBe(100);
      expect(g.height).toBe(680);
    }
  });

  test("west/north drags anchor the opposite edge (origin moves)", () => {
    const w = computePopupResize(start, "w", -150, 0);
    expect(w.left).toBe(-50);
    expect(w.width).toBe(950);

    const n = computePopupResize(start, "n", 0, -100);
    expect(n.top).toBe(0);
    expect(n.height).toBe(700);

    const nw = computePopupResize(start, "nw", -100, -50);
    expect(nw.left).toBe(0);
    expect(nw.width).toBe(900);
    expect(nw.top).toBe(50);
    expect(nw.height).toBe(650);
  });

  test("never shrinks below the overlay minimums", () => {
    const g = computePopupResize(start, "se", -10000, -10000);
    expect(g.width).toBe(OVERLAY_MIN_WIDTH);
    expect(g.height).toBe(OVERLAY_MIN_HEIGHT);
    // East/south drags keep the origin fixed while clamping.
    expect(g.left).toBe(100);
    expect(g.top).toBe(100);
  });

  test("clamped west/north drags keep the opposite edge pinned", () => {
    // Dragging the west edge far right would shrink below the minimum; the
    // origin must move so the right edge stays put.
    const g = computePopupResize(start, "w", 10000, 0);
    expect(g.width).toBe(OVERLAY_MIN_WIDTH);
    expect(g.left + g.width).toBe(start.left + start.width);

    const n = computePopupResize(start, "n", 0, 10000);
    expect(n.height).toBe(OVERLAY_MIN_HEIGHT);
    expect(n.top + n.height).toBe(start.top + start.height);
  });

  test("non-finite deltas are treated as zero", () => {
    const g = computePopupResize(start, "se", NaN, undefined as unknown as number);
    expect(g).toEqual(start);
  });
});

describe("isStaleCallState (stale-call auto-recovery)", () => {
  const live: CallLivenessInfo = {
    hasCallState: true,
    hasOverlayCleanup: true,
    overlayConnected: true,
    roomDestroyed: false,
  };

  test("no background state is never stale", () => {
    expect(isStaleCallState({ hasCallState: false, hasOverlayCleanup: false, overlayConnected: false, roomDestroyed: false })).toBe(false);
    expect(isStaleCallState({ hasCallState: false, hasOverlayCleanup: false, overlayConnected: true, roomDestroyed: true })).toBe(false);
  });

  test("live state (connected overlay, room intact) is never stale", () => {
    expect(isStaleCallState(live)).toBe(false);
    // Join in progress: callState set, cleanup pending, overlay connected.
    expect(isStaleCallState({ ...live, hasOverlayCleanup: false })).toBe(false);
  });

  test("detached overlay is stale even when the room looks alive", () => {
    expect(isStaleCallState({ ...live, overlayConnected: false })).toBe(true);
    expect(isStaleCallState({ ...live, hasCallState: false, overlayConnected: false })).toBe(true);
  });

  test("destroyed room is stale even while the overlay is connected", () => {
    expect(isStaleCallState({ ...live, roomDestroyed: true })).toBe(true);
    expect(isStaleCallState({ ...live, hasCallState: false, hasOverlayCleanup: true, roomDestroyed: true })).toBe(true);
  });
});