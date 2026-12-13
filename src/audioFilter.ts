/**
 * Discord-style outgoing voice isolation for the standalone web client.
 *
 * The raw microphone track is routed through a Web Audio graph:
 *
 *   mic -> high-pass 90 Hz -> low-pass 7800 Hz -> presence peak 2500 Hz
 *       -> analyser (speech-band RMS) -> smooth noise gate
 *       -> limiter -> MediaStreamAudioDestinationNode
 *
 * The returned destination track can be attached to every RTCRtpSender with
 * replaceTrack(), so enabling/disabling isolation never renegotiates a call.
 * The processor never stops the raw microphone track itself; the room owns the
 * track lifecycle and calls dispose() when the call ends or the mic changes.
 */

export const VOICE_ISOLATION_STORAGE_KEY = "steamwebrtc.voiceIsolation";

export const VOICE_ISOLATION = {
  highpassHz: 90,
  lowpassHz: 7800,
  presenceHz: 2500,
  presenceGainDb: 2.5,
  presenceQ: 1.0,
  gateThresholdDb: -45,
  gateFloorDb: -36,
  attackMs: 8,
  holdMs: 220,
  releaseMs: 120,
  fftSize: 1024,
  intervalMs: 20,
} as const;

export function dbToGain(db: number): number {
  if (!Number.isFinite(db)) return db < 0 ? 0 : 1;
  return Math.pow(10, db / 20);
}

export function gainToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0) return Number.NEGATIVE_INFINITY;
  return 20 * Math.log10(gain);
}

/** Root-mean-square of either float (-1..1) or unsigned-byte (0..255) samples. */
export function computeRms(samples: Float32Array | Uint8Array): number {
  if (!samples || samples.length === 0) return 0;
  let sum = 0;
  const isByte = samples instanceof Uint8Array;
  for (let i = 0; i < samples.length; i++) {
    const v = isByte ? ((samples[i] as number) - 128) / 128 : (samples[i] as number);
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * Target gain for one gate sample. Open (1.0) while the smoothed RMS is above
 * the speech threshold, otherwise the configured silence floor (-36 dB).
 */
export function gateTargetGain(rms: number, thresholdDb = VOICE_ISOLATION.gateThresholdDb, floorDb = VOICE_ISOLATION.gateFloorDb): number {
  const level = gainToDb(rms);
  return level >= thresholdDb ? 1 : dbToGain(floorDb);
}

/**
 * Exponential gate smoothing with a fast attack and a slower release. elapsedMs
 * is clamped so a suspended tab can never produce an instant jump.
 */
export function smoothGateGain(
  previous: number,
  target: number,
  elapsedMs: number,
  attackMs = VOICE_ISOLATION.attackMs,
  releaseMs = VOICE_ISOLATION.releaseMs
): number {
  const from = Number.isFinite(previous) ? Math.max(0, Math.min(1, previous)) : 1;
  const to = Number.isFinite(target) ? Math.max(0, Math.min(1, target)) : 1;
  if (Math.abs(to - from) < 0.0001) return to;
  const elapsed = Math.max(1, Math.min(250, Number.isFinite(elapsedMs) ? elapsedMs : 20));
  const timeConstant = to > from ? Math.max(1, attackMs) : Math.max(1, releaseMs);
  const alpha = 1 - Math.exp(-elapsed / timeConstant);
  return from + (to - from) * alpha;
}

/** True while the gate must stay open after the last detected speech sample. */
export function isGateHeld(lastSpeechAt: number, now: number, holdMs = VOICE_ISOLATION.holdMs): boolean {
  if (!Number.isFinite(lastSpeechAt) || !Number.isFinite(now)) return false;
  return now - lastSpeechAt < Math.max(0, holdMs);
}

/** WebRTC DSP + Chromium goog* constraints requested from getUserMedia. */
export function buildVoiceIsolationAudioConstraints(deviceId?: string): MediaTrackConstraints {
  const constraints: Record<string, unknown> = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    // Chromium / CEF honours the legacy goog* names alongside the standard ones.
    googEchoCancellation: true,
    googNoiseSuppression: true,
    googAutoGainControl: true,
    googHighpassFilter: true,
    googTypingNoiseDetection: true,
  };
  if (deviceId) constraints.deviceId = { exact: deviceId };
  return constraints as MediaTrackConstraints;
}

export interface VoiceIsolationProcessor {
  readonly rawTrack: MediaStreamTrack;
  readonly outputTrack: MediaStreamTrack;
  readonly context: AudioContext;
  readonly enabled: boolean;
  setEnabled(enabled: boolean): void;
  dispose(): void;
}

export interface CreateVoiceIsolationOptions {
  win?: Window | null;
  intervalMs?: number;
  thresholdDb?: number;
  floorDb?: number;
}

type AudioWindow = Window & typeof globalThis & {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
  MediaStream?: typeof MediaStream;
};

function resolveWindow(win?: Window | null): AudioWindow | null {
  if (win) return win as AudioWindow;
  return typeof window !== "undefined" ? (window as AudioWindow) : null;
}

function disconnectNode(node: AudioNode | null | undefined): void {
  if (!node) return;
  try { node.disconnect(); } catch { /* ignore */ }
}

export function isVoiceIsolationSupported(win?: Window | null): boolean {
  const w = resolveWindow(win);
  if (!w) return false;
  return !!(w.AudioContext || w.webkitAudioContext);
}

/**
 * Builds the live voice-isolation graph for one raw microphone track.
 * Returns null when Web Audio (or MediaStream) is unavailable, in which case
 * callers must keep sending the raw track.
 */
export function createVoiceIsolationProcessor(
  rawTrack: MediaStreamTrack,
  options: CreateVoiceIsolationOptions = {}
): VoiceIsolationProcessor | null {
  if (!rawTrack) return null;
  const w = resolveWindow(options.win);
  if (!w) return null;
  const Ctor = w.AudioContext || w.webkitAudioContext;
  const MediaStreamCtor = w.MediaStream || (typeof MediaStream !== "undefined" ? MediaStream : null);
  if (!Ctor || !MediaStreamCtor) return null;

  let context: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let highpass: BiquadFilterNode | null = null;
  let lowpass: BiquadFilterNode | null = null;
  let presence: BiquadFilterNode | null = null;
  let analyser: AnalyserNode | null = null;
  let gate: GainNode | null = null;
  let limiter: DynamicsCompressorNode | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;
  let outputTrack: MediaStreamTrack | null = null;
  let timer: number | null = null;
  let disposed = false;
  let enabled = true;

  try {
    context = new Ctor({ latencyHint: "interactive" });
    source = context.createMediaStreamSource(new MediaStreamCtor([rawTrack]));

    highpass = context.createBiquadFilter();
    highpass.type = "highpass";
    highpass.frequency.value = VOICE_ISOLATION.highpassHz;
    highpass.Q.value = 0.7;

    lowpass = context.createBiquadFilter();
    lowpass.type = "lowpass";
    lowpass.frequency.value = VOICE_ISOLATION.lowpassHz;
    lowpass.Q.value = 0.7;

    presence = context.createBiquadFilter();
    presence.type = "peaking";
    presence.frequency.value = VOICE_ISOLATION.presenceHz;
    presence.gain.value = VOICE_ISOLATION.presenceGainDb;
    presence.Q.value = VOICE_ISOLATION.presenceQ;

    analyser = context.createAnalyser();
    analyser.fftSize = VOICE_ISOLATION.fftSize;
    analyser.smoothingTimeConstant = 0.35;

    gate = context.createGain();
    gate.gain.value = 1;

    limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 6;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.25;

    destination = context.createMediaStreamDestination();
    outputTrack = destination.stream.getAudioTracks()[0] || null;
    if (!outputTrack) throw new Error("No isolated audio track produced");

    source.connect(highpass);
    highpass.connect(lowpass);
    lowpass.connect(presence);
    presence.connect(analyser);
    analyser.connect(gate);
    gate.connect(limiter);
    limiter.connect(destination);

    if (context.state === "suspended") void context.resume().catch((): void => undefined);
  } catch {
    try { outputTrack?.stop(); } catch { /* ignore */ }
    try { if (context && context.state !== "closed") void context.close().catch((): void => undefined); } catch { /* ignore */ }
    return null;
  }

  const thresholdDb = options.thresholdDb ?? VOICE_ISOLATION.gateThresholdDb;
  const floorDb = options.floorDb ?? VOICE_ISOLATION.gateFloorDb;
  const intervalMs = Math.max(10, options.intervalMs ?? VOICE_ISOLATION.intervalMs);
  const samples = new Float32Array(analyser.fftSize);
  const byteSamples = new Uint8Array(analyser.fftSize);
  let smoothedGain = 1;
  let lastSpeechAt = Date.now();
  let lastTickAt = Date.now();

  const tick = (): void => {
    if (disposed || !context || !analyser || !gate) return;
    const now = Date.now();
    let rms = 0;
    try {
      const anyAnalyser = analyser as AnalyserNode & { getFloatTimeDomainData?: (data: Float32Array) => void };
      if (typeof anyAnalyser.getFloatTimeDomainData === "function") {
        anyAnalyser.getFloatTimeDomainData(samples);
        rms = computeRms(samples);
      } else {
        analyser.getByteTimeDomainData(byteSamples);
        rms = computeRms(byteSamples);
      }
    } catch {
      rms = 0;
    }
    if (rms >= dbToGain(thresholdDb)) lastSpeechAt = now;
    const held = isGateHeld(lastSpeechAt, now, VOICE_ISOLATION.holdMs);
    const target = held ? 1 : dbToGain(floorDb);
    smoothedGain = smoothGateGain(smoothedGain, target, now - lastTickAt);
    lastTickAt = now;
    try {
      // setTargetAtTime adds micro-smoothing on top of the per-frame RMS gate.
      gate.gain.setTargetAtTime(smoothedGain, context.currentTime, 0.005);
    } catch {
      try { gate.gain.value = smoothedGain; } catch { /* ignore */ }
    }
  };

  const scheduler = w.setInterval || setInterval;
  timer = scheduler(tick, intervalMs) as unknown as number;
  tick();

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (timer != null) {
      try { w.clearInterval(timer); } catch { try { clearInterval(timer); } catch { /* ignore */ } }
      timer = null;
    }
    disconnectNode(source);
    disconnectNode(highpass);
    disconnectNode(lowpass);
    disconnectNode(presence);
    disconnectNode(analyser);
    disconnectNode(gate);
    disconnectNode(limiter);
    disconnectNode(destination);
    try { outputTrack?.stop(); } catch { /* ignore */ }
    try { if (context && context.state !== "closed") void context.close().catch((): void => undefined); } catch { /* ignore */ }
  };

  return {
    rawTrack,
    outputTrack,
    context,
    get enabled() { return enabled; },
    setEnabled(on: boolean): void {
      enabled = !!on;
      if (disposed || !gate || !context) return;
      const value = enabled ? smoothedGain : 1;
      try { gate.gain.setValueAtTime(value, context.currentTime); } catch { /* ignore */ }
      if (enabled) tick();
    },
    dispose,
  };
}

export function readVoiceIsolationPreference(win?: Window | null): boolean {
  const w = resolveWindow(win);
  try {
    const raw = w?.localStorage?.getItem(VOICE_ISOLATION_STORAGE_KEY);
    return raw !== "0";
  } catch {
    return true;
  }
}

export function writeVoiceIsolationPreference(win: Window | null | undefined, enabled: boolean): void {
  const w = resolveWindow(win);
  try {
    if (!w?.localStorage) return;
    if (enabled) w.localStorage.setItem(VOICE_ISOLATION_STORAGE_KEY, "1");
    else w.localStorage.setItem(VOICE_ISOLATION_STORAGE_KEY, "0");
  } catch { /* ignore */ }
}
