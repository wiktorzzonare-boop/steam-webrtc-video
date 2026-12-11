import { describe, expect, test } from "bun:test";
import {
  CAMERA_QUALITY_PRESETS,
  DEFAULT_WEB_CLIENT_BASE_URL,
  QUALITY_MAX_HEIGHTS,
  SCREEN_QUALITY_PRESETS,
  SOURCE_MAX_HEIGHT_IDEAL,
  TRANSIENT_NOTICE_MS,
  buildWebInviteUrl,
  computeOutgoingBitrateBps,
  computeQualityBitrateBps,
  computeScaleResolutionDownBy,
  createNoticeAutoClear,
  parseQualityRequest,
  presetToVideoConstraints,
  qualityLabel,
  resolveWebClientBaseUrl,
  type QualityMaxHeight,
} from "../frontend/roomLogic";

describe("quality-request packet validation", () => {
  test("accepts exactly the allowed maxHeight values", () => {
    for (const mh of QUALITY_MAX_HEIGHTS) {
      const parsed = parseQualityRequest({ type: "quality-request", maxHeight: mh });
      expect(parsed).not.toBeNull();
      expect(parsed?.maxHeight).toBe(mh);
    }
  });

  test("rejects malformed, extra-field-free but wrong-typed packets", () => {
    expect(parseQualityRequest(null)).toBeNull();
    expect(parseQualityRequest(undefined)).toBeNull();
    expect(parseQualityRequest("quality-request")).toBeNull();
    expect(parseQualityRequest({})).toBeNull();
    expect(parseQualityRequest({ type: "other", maxHeight: 720 })).toBeNull();
    expect(parseQualityRequest({ type: "quality-request" })).toBeNull();
    expect(parseQualityRequest({ type: "quality-request", maxHeight: "720" })).toBeNull();
    expect(parseQualityRequest({ type: "quality-request", maxHeight: NaN })).toBeNull();
    expect(parseQualityRequest({ type: "quality-request", maxHeight: Infinity })).toBeNull();
  });

  test("rejects disallowed heights", () => {
    expect(parseQualityRequest({ type: "quality-request", maxHeight: 1080 })).toBeNull();
    expect(parseQualityRequest({ type: "quality-request", maxHeight: 144 })).toBeNull();
    expect(parseQualityRequest({ type: "quality-request", maxHeight: -360 })).toBeNull();
    expect(parseQualityRequest({ type: "quality-request", maxHeight: 721 })).toBeNull();
    expect(parseQualityRequest({ type: "quality-request", maxHeight: 359 })).toBeNull();
  });
});

describe("incoming quality scaling math", () => {
  test("computeScaleResolutionDownBy scales source down to the requested height", () => {
    expect(computeScaleResolutionDownBy(1080, 720)).toBe(1.5);
    expect(computeScaleResolutionDownBy(1080, 480)).toBe(2.25);
    expect(computeScaleResolutionDownBy(720, 360)).toBe(2);
    expect(computeScaleResolutionDownBy(2160, 720)).toBe(3);
  });

  test("never scales below 1 and treats 0 (Källa) as unrestricted", () => {
    expect(computeScaleResolutionDownBy(360, 720)).toBe(1);
    expect(computeScaleResolutionDownBy(480, 720)).toBe(1);
    expect(computeScaleResolutionDownBy(1080, 0)).toBe(1);
    expect(computeScaleResolutionDownBy(0, 720)).toBe(1);
    expect(computeScaleResolutionDownBy(NaN, 720)).toBe(1);
    expect(computeScaleResolutionDownBy(-100, 360)).toBe(1);
  });

  test("computeQualityBitrateBps maps heights to bitrates and 0 to null", () => {
    expect(computeQualityBitrateBps(360)).toBe(600_000);
    expect(computeQualityBitrateBps(480)).toBe(1_100_000);
    expect(computeQualityBitrateBps(720)).toBe(2_000_000);
    expect(computeQualityBitrateBps(0)).toBeNull();
  });

  test("qualityLabel is Swedish and marks 0 as Källa", () => {
    expect(qualityLabel(0)).toBe("Källa");
    expect(qualityLabel(360)).toBe("360p");
    expect(qualityLabel(480)).toBe("480p");
    expect(qualityLabel(720)).toBe("720p");
  });
});

describe("outgoing quality presets", () => {
  test("camera presets are 720p, 1080p and unrestricted source", () => {
    expect(CAMERA_QUALITY_PRESETS.map((p) => p.maxHeight)).toEqual([720, 1080, 0]);
    expect(CAMERA_QUALITY_PRESETS.every((p) => p.frameRate === undefined)).toBe(true);
  });

  test("screen presets carry frame rates for the capped options", () => {
    expect(SCREEN_QUALITY_PRESETS.map((p) => p.maxHeight)).toEqual([720, 1080, 0]);
    expect(SCREEN_QUALITY_PRESETS[0].frameRate).toBe(30);
    expect(SCREEN_QUALITY_PRESETS[1].frameRate).toBe(60);
  });

  test("presetToVideoConstraints always sets height; frameRate only when defined", () => {
    expect(presetToVideoConstraints(CAMERA_QUALITY_PRESETS[0])).toEqual({ height: { ideal: 720 } });
    expect(presetToVideoConstraints(CAMERA_QUALITY_PRESETS[2])).toEqual({ height: { ideal: SOURCE_MAX_HEIGHT_IDEAL } });
    expect(presetToVideoConstraints(SCREEN_QUALITY_PRESETS[1])).toEqual({ height: { ideal: 1080 }, frameRate: { ideal: 60 } });
    expect(presetToVideoConstraints(SCREEN_QUALITY_PRESETS[2])).toEqual({ height: { ideal: SOURCE_MAX_HEIGHT_IDEAL } });
  });

  test("computeOutgoingBitrateBps caps 720p/1080p and leaves source uncapped", () => {
    expect(computeOutgoingBitrateBps(720)).toBe(2_000_000);
    expect(computeOutgoingBitrateBps(1080)).toBe(4_000_000);
    expect(computeOutgoingBitrateBps(0)).toBeNull();
  });
});

describe("web client base URL resolution", () => {
  test("falls back to the shipped default when nothing valid is saved", () => {
    expect(resolveWebClientBaseUrl("")).toBe(DEFAULT_WEB_CLIENT_BASE_URL);
    expect(resolveWebClientBaseUrl(null)).toBe(DEFAULT_WEB_CLIENT_BASE_URL);
    expect(resolveWebClientBaseUrl(undefined)).toBe(DEFAULT_WEB_CLIENT_BASE_URL);
    expect(resolveWebClientBaseUrl("not a url")).toBe(DEFAULT_WEB_CLIENT_BASE_URL);
    expect(resolveWebClientBaseUrl("http://insecure.example.com")).toBe(DEFAULT_WEB_CLIENT_BASE_URL);
  });

  test("keeps a valid saved override", () => {
    expect(resolveWebClientBaseUrl("https://example.com/call")).toBe("https://example.com/call");
    expect(resolveWebClientBaseUrl("http://localhost:8080/")).toBe("http://localhost:8080/");
  });

  test("buildWebInviteUrl never produces double slashes", () => {
    expect(buildWebInviteUrl("AbCd1234EfGh12345678", "")).toBe(`${DEFAULT_WEB_CLIENT_BASE_URL}#AbCd1234EfGh12345678`);
    expect(buildWebInviteUrl("AbCd1234EfGh12345678", "https://example.com/base///")).toBe("https://example.com/base/#AbCd1234EfGh12345678");
    expect(buildWebInviteUrl("AbCd1234EfGh12345678", null)).toContain(DEFAULT_WEB_CLIENT_BASE_URL);
  });

  test("invalid saved base URLs fall back to the shipped default", () => {
    expect(buildWebInviteUrl("AbCd1234EfGh12345678", "not a url")).toBe(`${DEFAULT_WEB_CLIENT_BASE_URL}#AbCd1234EfGh12345678`);
    expect(buildWebInviteUrl("AbCd1234EfGh12345678", "http://insecure.example.com")).toBe(`${DEFAULT_WEB_CLIENT_BASE_URL}#AbCd1234EfGh12345678`);
    expect(buildWebInviteUrl("AbCd1234EfGh12345678", "   ")).toBe(`${DEFAULT_WEB_CLIENT_BASE_URL}#AbCd1234EfGh12345678`);
    expect(resolveWebClientBaseUrl("   ")).toBe(DEFAULT_WEB_CLIENT_BASE_URL);
  });
});

describe("transient notice auto-clear", () => {
  type TimerId = ReturnType<typeof setTimeout>;
  function makeClock(): {
    schedule: (fn: () => void, ms: number) => TimerId;
    unschedule: (id: TimerId) => void;
    advance: (ms: number) => void;
    pending: () => number;
  } {
    let now = 0;
    let nextId = 1;
    let timers: Array<{ id: TimerId; due: number; fn: () => void }> = [];
    return {
      schedule(fn: () => void, ms: number): TimerId {
        const id = nextId++ as unknown as TimerId;
        timers.push({ id, due: now + ms, fn });
        return id;
      },
      unschedule(id: TimerId): void {
        timers = timers.filter((t) => t.id !== id);
      },
      advance(ms: number): void {
        now += ms;
        const due = timers.filter((t) => t.due <= now);
        timers = timers.filter((t) => t.due > now);
        for (const t of due) t.fn();
      },
      pending: () => timers.length,
    };
  }

  test("transient notices auto-clear after TRANSIENT_NOTICE_MS", () => {
    const clock = makeClock();
    const shown: string[] = [];
    const notice = createNoticeAutoClear((text) => shown.push(text), clock.schedule, clock.unschedule);

    notice.show("Mikrofon: AV", true);
    expect(shown).toEqual(["Mikrofon: AV"]);
    clock.advance(TRANSIENT_NOTICE_MS - 1);
    expect(shown).toEqual(["Mikrofon: AV"]);
    clock.advance(1);
    expect(shown).toEqual(["Mikrofon: AV", ""]);
  });

  test("persistent notices never auto-clear", () => {
    const clock = makeClock();
    const shown: string[] = [];
    const notice = createNoticeAutoClear((text) => shown.push(text), clock.schedule, clock.unschedule);

    notice.show("Kameran gav ingen bild.", false);
    clock.advance(TRANSIENT_NOTICE_MS * 3);
    expect(shown).toEqual(["Kameran gav ingen bild."]);
  });

  test("a newer transient notice replaces the pending clear", () => {
    const clock = makeClock();
    const shown: string[] = [];
    const notice = createNoticeAutoClear((text) => shown.push(text), clock.schedule, clock.unschedule);

    notice.show("Första", true);
    clock.advance(TRANSIENT_NOTICE_MS - 500);
    notice.show("Andra", true);
    clock.advance(TRANSIENT_NOTICE_MS);
    // Only the second notice's timer fired; the first was cancelled.
    expect(shown).toEqual(["Första", "Andra", ""]);
  });

  test("cancel() stops a pending auto-clear", () => {
    const clock = makeClock();
    const shown: string[] = [];
    const notice = createNoticeAutoClear((text) => shown.push(text), clock.schedule, clock.unschedule);

    notice.show("Klistrade", true);
    notice.cancel();
    clock.advance(TRANSIENT_NOTICE_MS * 2);
    expect(shown).toEqual(["Klistrade"]);
  });

  test("empty transient text does not schedule a timer", () => {
    const clock = makeClock();
    const shown: string[] = [];
    const notice = createNoticeAutoClear((text) => shown.push(text), clock.schedule, clock.unschedule);

    notice.show("", true);
    clock.advance(TRANSIENT_NOTICE_MS * 2);
    expect(shown).toEqual([""]);
    expect(clock.pending()).toBe(0);
  });
});

describe("quality type surface", () => {
  test("QualityMaxHeight only admits the allowed values", () => {
    const values: QualityMaxHeight[] = [0, 360, 480, 720];
    expect(values).toEqual([...QUALITY_MAX_HEIGHTS]);
  });
});
