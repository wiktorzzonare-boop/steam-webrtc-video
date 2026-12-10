import { describe, expect, test } from "bun:test";
import {
  VOICE_ISOLATION,
  VOICE_ISOLATION_STORAGE_KEY,
  buildVoiceIsolationAudioConstraints,
  computeRms,
  createVoiceIsolationProcessor,
  dbToGain,
  gainToDb,
  gateTargetGain,
  isGateHeld,
  readVoiceIsolationPreference,
  smoothGateGain,
  writeVoiceIsolationPreference,
} from "../frontend/audioFilter";

function audioParam(): { value: number; setTargetAtTime: (v: number) => void; setValueAtTime: (v: number) => void } {
  return {
    value: 0,
    setTargetAtTime(this: { value: number }, v: number) { this.value = v; },
    setValueAtTime(this: { value: number }, v: number) { this.value = v; },
  };
}

function makeNode() {
  return {
    type: "",
    connected: false,
    disconnected: false,
    frequency: audioParam(),
    Q: audioParam(),
    gain: audioParam(),
    threshold: audioParam(),
    knee: audioParam(),
    ratio: audioParam(),
    attack: audioParam(),
    release: audioParam(),
    fftSize: 0,
    smoothingTimeConstant: 0,
    get frequencyBinCount() { return Math.floor(this.fftSize / 2); },
    connect() { this.connected = true; },
    disconnect() { this.disconnected = true; },
    getFloatTimeDomainData(data: Float32Array) { data.fill(0); },
    getByteTimeDomainData(data: Uint8Array) { data.fill(128); },
  };
}

function setupAudioEnvironment() {
  const outputTrack = { kind: "audio", enabled: true, stopped: false, stop() { this.stopped = true; } };
  const ctx = {
    state: "running",
    currentTime: 0,
    closed: false,
    resume() { return Promise.resolve(); },
    close() { this.closed = true; return Promise.resolve(); },
    createMediaStreamSource() { return makeNode(); },
    createBiquadFilter() { return makeNode(); },
    createAnalyser() { return makeNode(); },
    createGain() { return makeNode(); },
    createDynamicsCompressor() { return makeNode(); },
    createMediaStreamDestination() {
      return {
        connect() {},
        disconnect() { (this as { disconnected?: boolean }).disconnected = true; },
        stream: { getAudioTracks: () => [outputTrack], getTracks: () => [outputTrack] },
      };
    },
  };

  class FakeMediaStream {
    tracks: unknown[];
    constructor(tracks: unknown[] = []) { this.tracks = tracks; }
    getAudioTracks() { return this.tracks.filter((t) => (t as { kind?: string }).kind === "audio"); }
    getTracks() { return this.tracks; }
  }

  let tick: (() => void) | null = null;
  const win = {
    AudioContext: function AudioContext() { return ctx; },
    MediaStream: FakeMediaStream,
    setInterval: (fn: () => void) => { tick = fn; return 1; },
    clearInterval: () => { tick = null; },
  };
  return { win, ctx, outputTrack, runTick: () => tick?.() };
}

describe("voice isolation pure helpers", () => {
  test("dB/gain conversion is stable at common levels", () => {
    expect(dbToGain(0)).toBeCloseTo(1, 6);
    expect(dbToGain(-6)).toBeCloseTo(0.501, 2);
    expect(dbToGain(-36)).toBeCloseTo(0.0158, 3);
    expect(gainToDb(1)).toBeCloseTo(0, 6);
    expect(gainToDb(0)).toBe(Number.NEGATIVE_INFINITY);
  });

  test("computeRms handles float and unsigned-byte samples", () => {
    expect(computeRms(new Float32Array([1, -1, 1, -1]))).toBeCloseTo(1, 6);
    expect(computeRms(new Float32Array([0, 0, 0, 0]))).toBe(0);
    expect(computeRms(new Uint8Array([128, 128, 128, 128]))).toBe(0);
    expect(computeRms(new Uint8Array([255, 1, 255, 1]))).toBeCloseTo(0.992, 2);
  });

  test("gate opens for speech and falls to the configured silence floor", () => {
    expect(gateTargetGain(dbToGain(-20))).toBe(1);
    expect(gateTargetGain(0)).toBeCloseTo(dbToGain(VOICE_ISOLATION.gateFloorDb), 6);
    expect(gateTargetGain(dbToGain(-80))).toBeCloseTo(dbToGain(VOICE_ISOLATION.gateFloorDb), 6);
  });

  test("gate smoothing uses fast attack and slower release with clamped elapsed", () => {
    const attack = smoothGateGain(0, 1, 8, 8, 120);
    const release = smoothGateGain(1, 0, 8, 8, 120);
    // Attack should cover a larger fraction of the distance to its target than
    // release does; i.e. opening is faster than closing.
    expect(attack).toBeGreaterThan(1 - release);
    expect(smoothGateGain(0, 1, 10_000, 8, 120)).toBeLessThanOrEqual(1);
    expect(smoothGateGain(1, 0, -100, 8, 120)).toBeLessThan(1);
  });

  test("hold keeps the gate open briefly after the last speech sample", () => {
    expect(isGateHeld(1000, 1100, 220)).toBe(true);
    expect(isGateHeld(1000, 1250, 220)).toBe(false);
    expect(isGateHeld(Number.NaN, 1250)).toBe(false);
  });
});

describe("voice isolation constraints and preferences", () => {
  test("requests standard and Chromium goog DSP constraints", () => {
    const constraints = buildVoiceIsolationAudioConstraints() as unknown as Record<string, unknown>;
    expect(constraints.echoCancellation).toBe(true);
    expect(constraints.noiseSuppression).toBe(true);
    expect(constraints.autoGainControl).toBe(true);
    expect(constraints.googEchoCancellation).toBe(true);
    expect(constraints.googNoiseSuppression).toBe(true);
    expect(constraints.googAutoGainControl).toBe(true);
    expect(constraints.googHighpassFilter).toBe(true);
    expect(constraints.deviceId).toBeUndefined();
  });

  test("adds an exact deviceId for microphone switching", () => {
    const constraints = buildVoiceIsolationAudioConstraints("mic-42") as unknown as Record<string, unknown>;
    expect(constraints.deviceId).toEqual({ exact: "mic-42" });
  });

  test("preference defaults to ON and persists OFF/ON", () => {
    const store = new Map<string, string>();
    const fakeWin = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
      },
    } as unknown as Window;

    expect(readVoiceIsolationPreference(fakeWin)).toBe(true);
    writeVoiceIsolationPreference(fakeWin, false);
    expect(store.get(VOICE_ISOLATION_STORAGE_KEY)).toBe("0");
    expect(readVoiceIsolationPreference(fakeWin)).toBe(false);
    writeVoiceIsolationPreference(fakeWin, true);
    expect(readVoiceIsolationPreference(fakeWin)).toBe(true);
  });
});

describe("voice isolation processor lifecycle", () => {
  test("creates a graph, ticks safely, and closes the AudioContext on dispose", () => {
    const env = setupAudioEnvironment();
    const rawTrack = { kind: "audio", enabled: true } as unknown as MediaStreamTrack;
    const processor = createVoiceIsolationProcessor(rawTrack, { win: env.win as unknown as Window });
    expect(processor).not.toBeNull();
    expect(processor?.outputTrack).toBe(env.outputTrack as unknown as MediaStreamTrack);
    expect(processor?.context).toBe(env.ctx as unknown as AudioContext);

    expect(() => env.runTick()).not.toThrow();
    processor?.setEnabled(false);
    processor?.setEnabled(true);

    processor?.dispose();
    expect(env.outputTrack.stopped).toBe(true);
    expect(env.ctx.closed).toBe(true);
    // Idempotent cleanup must not throw or stop a second time.
    expect(() => processor?.dispose()).not.toThrow();
  });

  test("returns null instead of throwing when Web Audio is unavailable", () => {
    const rawTrack = { kind: "audio", enabled: true } as unknown as MediaStreamTrack;
    expect(createVoiceIsolationProcessor(rawTrack, { win: {} as unknown as Window })).toBeNull();
  });
});
