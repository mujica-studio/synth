// Standalone 16-Channel GM + SoundFont2 (.sf2) Web Audio Host Bridge & WebMIDI Controller for Mujica Studio.
// Powered by Mujica Studio's pure-Pion WebAssembly synthesizer (`mujica_synth.wasm`) running inside
// a dedicated real-time `AudioWorkletProcessor` (`mujica_synth_worklet.mjs`), with an automatic
// main-thread Pion WASM fallback when `AudioWorklet` is unavailable (e.g. non-secure HTTP origins).
// Consumes the structured `__MUJICA_AUDIO__:` / `__MUJICA_SETTINGS_SAVE__:` / `__MUJICA_MIDI_CTL__:`
// wire protocols emitted by `mujica_synth`.

export const AUDIO_WIRE_PREFIX = "__MUJICA_AUDIO__:";
export const SETTINGS_SAVE_PREFIX = "__MUJICA_SETTINGS_SAVE__:";
export const MIDI_CTL_PREFIX = "__MUJICA_MIDI_CTL__:";
export const SETTINGS_STORAGE_KEY = "mujica.studio.settings.v2";

export function midiToHz(pitch) {
  return 440 * Math.pow(2, (pitch - 69) / 12);
}

export function parseAudioWire(line) {
  if (typeof line !== "string" || !line.startsWith(AUDIO_WIRE_PREFIX)) return null;
  const parts = line.slice(AUDIO_WIRE_PREFIX.length).split(":");
  const kind = (parts[0] || "").toUpperCase();
  if (kind === "ON") {
    // Support both v0.2+ (ON:ch:pitch:vel) and v0.1 (ON:pitch:vel)
    if (parts.length >= 4) {
      return {
        type: "ON",
        channel: parseInt(parts[1], 10) || 0,
        pitch: parseInt(parts[2], 10) || 60,
        velocity: parseInt(parts[3], 10) || 96,
      };
    }
    return {
      type: "ON",
      channel: 0,
      pitch: parseInt(parts[1], 10) || 60,
      velocity: parseInt(parts[2], 10) || 96,
    };
  }
  if (kind === "OFF") {
    if (parts.length >= 3) {
      return {
        type: "OFF",
        channel: parseInt(parts[1], 10) || 0,
        pitch: parseInt(parts[2], 10) || 60,
      };
    }
    return { type: "OFF", channel: 0, pitch: parseInt(parts[1], 10) || 60 };
  }
  if (kind === "CC") {
    return {
      type: "CC",
      channel: parseInt(parts[1], 10) || 0,
      controller: parseInt(parts[2], 10) || 64,
      value: parseInt(parts[3], 10) || 0,
    };
  }
  if (kind === "SUSTAIN") {
    return {
      type: "CC",
      channel: 0,
      controller: 64,
      value: parts[1] === "1" || parts[1] === "true" ? 127 : 0,
    };
  }
  if (kind === "PROG") {
    return {
      type: "PROG",
      channel: parseInt(parts[1], 10) || 0,
      bank: parseInt(parts[2], 10) || 0,
      program: parseInt(parts[3], 10) || 0,
    };
  }
  if (kind === "VOL") {
    return {
      type: "VOL",
      channel: parseInt(parts[1], 10) || 0,
      pct: parseInt(parts[2], 10) ?? 100,
    };
  }
  if (kind === "MASTER") {
    return { type: "MASTER", pct: parseInt(parts[1], 10) ?? 85 };
  }
  if (kind === "PIANO") {
    const paramId = parseInt(parts[1], 10);
    const val = parseInt(parts[2], 10);
    if (Number.isNaN(paramId) || Number.isNaN(val)) return null;
    return { type: "PIANO", id: paramId, val };
  }
  if (kind === "CLICK") {
    return { type: "CLICK", accent: parts[1] === "1" || parts[1] === "true" };
  }
  if (kind === "PANIC" || kind === "ALLOFF") {
    return { type: "PANIC" };
  }
  return null;
}

// Fast header validation + preset count scan (actual full SF2 RIFF/sfbk parsing runs in Pion WASM).
function quickValidateSf2(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  if (bytes.length < 64) {
    throw new Error("Not a valid SoundFont2 (RIFF/sfbk) file");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fourcc = (off) =>
    String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
  if (fourcc(0) !== "RIFF" || fourcc(8) !== "sfbk") {
    throw new Error("Not a valid SoundFont2 (RIFF/sfbk) file");
  }
  let presets = 0;
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const id = fourcc(pos);
    const sz = dv.getUint32(pos + 4, true);
    const body = pos + 8;
    if (body + sz > bytes.length) break;
    if (id === "LIST" && sz >= 4 && fourcc(body) === "pdta") {
      let sp = body + 4;
      const end = body + sz;
      while (sp + 8 <= end) {
        const sid = fourcc(sp);
        const ssz = dv.getUint32(sp + 4, true);
        if (sid === "phdr") {
          presets = Math.max(0, Math.floor(ssz / 38) - 1);
          break;
        }
        sp += 8 + ssz + (ssz & 1);
      }
      break;
    }
    pos = body + sz + (sz & 1);
  }
  return { bytes, presets };
}

// --- Multi-Velocity Stereo Piano Pack ("MPK1" transport -> "MUJP" in-WASM PCM) ---

export const PIANO_PACK_CACHE_NAME = "mujica-soundpacks-v1";

/**
 * Parse a compressed `MPK1` multi-velocity piano pack container.
 * Layout:
 *   Header (20B): "MPK1", u16 version (=1), u16 zoneCount, u32 targetSampleRate, u32 flags, u32 metaJsonLen
 *   Meta JSON (metaJsonLen bytes, UTF-8)
 *   Zone Directory (zoneCount * 16B):
 *     u8 rootPitch, u8 keyLo, u8 keyHi, u8 velLo, u8 velHi, u8 channels, i16 gainCb, u32 offset, u32 len
 *   Concatenated audio payloads (MP3/OGG/AAC decodable by Web Audio `decodeAudioData`).
 */
export function parseMpk1(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  if (bytes.length < 36) {
    throw new Error("Invalid MPK1 piano pack: file too short");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== "MPK1") {
    throw new Error(`Invalid MPK1 piano pack: bad magic "${magic}"`);
  }
  const version = dv.getUint16(4, true);
  if (version !== 1) {
    throw new Error(`Unsupported MPK1 version: ${version}`);
  }
  const zoneCount = dv.getUint16(6, true);
  const sampleRate = dv.getUint32(8, true);
  const flags = dv.getUint32(12, true);
  const metaLen = dv.getUint32(16, true);
  if (zoneCount <= 0 || zoneCount > 4096) {
    throw new Error(`Invalid MPK1 zone count: ${zoneCount}`);
  }
  if (sampleRate < 8000 || sampleRate > 192000) {
    throw new Error(`Invalid MPK1 sample rate: ${sampleRate}`);
  }
  const dirOff = 20 + metaLen;
  const payloadBase = dirOff + zoneCount * 16;
  if (payloadBase > bytes.length) {
    throw new Error("Invalid MPK1 piano pack: truncated directory");
  }
  let meta = {};
  if (metaLen > 0) {
    try {
      const metaText = new TextDecoder("utf-8").decode(bytes.subarray(20, 20 + metaLen));
      meta = JSON.parse(metaText);
    } catch {
      meta = {};
    }
  }
  const zones = [];
  for (let i = 0; i < zoneCount; i++) {
    const o = dirOff + i * 16;
    const rootPitch = bytes[o] & 127;
    const keyLo = bytes[o + 1] & 127;
    const keyHi = bytes[o + 2] & 127;
    const velLo = bytes[o + 3] & 127;
    const velHi = bytes[o + 4] & 127;
    const channels = bytes[o + 5] === 1 ? 1 : 2;
    const gainCb = dv.getInt16(o + 6, true);
    const relOffset = dv.getUint32(o + 8, true);
    const len = dv.getUint32(o + 12, true);
    const absStart = payloadBase + relOffset;
    if (len === 0 || absStart + len > bytes.length) {
      throw new Error(`Invalid MPK1 zone ${i}: payload out of bounds`);
    }
    zones.push({
      rootPitch,
      keyLo,
      keyHi,
      velLo,
      velHi,
      channels,
      gainCb,
      audioBytes: bytes.subarray(absStart, absStart + len),
    });
  }
  return { version, zoneCount, sampleRate, flags, meta, zones };
}

function resampleChannelLinear(src, srcRate, dstRate) {
  if (srcRate === dstRate || src.length < 2) return src;
  const dstLen = Math.max(2, Math.round((src.length * dstRate) / srcRate));
  const out = new Float32Array(dstLen);
  const ratio = srcRate / dstRate;
  const last = src.length - 1;
  for (let i = 0; i < dstLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = src[idx < last ? idx : last];
    const s1 = src[idx + 1 < last ? idx + 1 : last];
    out[i] = s0 + frac * (s1 - s0);
  }
  return out;
}

/**
 * Pack decoded stereo/mono Float32 zones into the in-WASM `MUJP` Int16 LE binary bank.
 */
export function packMujp(decodedZones, sampleRate, channels = 2) {
  const ch = channels === 1 ? 1 : 2;
  const zoneCount = decodedZones.length;
  let totalFrames = 0;
  for (const z of decodedZones) {
    totalFrames += z.left.length;
  }
  const pcmOffset = 16 + zoneCount * 20;
  const totalBytes = pcmOffset + totalFrames * ch * 2;
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);

  // Header (16 bytes)
  out[0] = 77; // M
  out[1] = 85; // U
  out[2] = 74; // J
  out[3] = 80; // P
  dv.setUint16(4, 1, true);
  dv.setUint16(6, zoneCount, true);
  dv.setUint32(8, sampleRate, true);
  dv.setUint32(12, ch, true);

  let frameCursor = 0;
  let pcmByteCursor = pcmOffset;
  for (let i = 0; i < zoneCount; i++) {
    const z = decodedZones[i];
    const left = z.left;
    const right = z.right || left;
    const frameCount = left.length;
    const o = 16 + i * 20;
    out[o] = z.rootPitch & 127;
    out[o + 1] = z.keyLo & 127;
    out[o + 2] = z.keyHi & 127;
    out[o + 3] = z.velLo & 127;
    out[o + 4] = z.velHi & 127;
    out[o + 5] = z.rootPitch >= 90 ? 1 : 0; // bit 0: undamped high register
    dv.setInt16(o + 6, z.gainCb | 0, true);
    dv.setUint32(o + 8, frameCursor, true);
    dv.setUint32(o + 12, frameCount, true);
    dv.setUint16(o + 16, z.releaseMs | 0, true);
    dv.setUint16(o + 18, 0, true);

    if (ch === 2) {
      for (let f = 0; f < frameCount; f++) {
        const l = Math.max(-1, Math.min(1, left[f]));
        const r = Math.max(-1, Math.min(1, right[f]));
        dv.setInt16(pcmByteCursor, Math.round(l * 32767), true);
        dv.setInt16(pcmByteCursor + 2, Math.round(r * 32767), true);
        pcmByteCursor += 4;
      }
    } else {
      for (let f = 0; f < frameCount; f++) {
        const s = Math.max(-1, Math.min(1, left[f]));
        dv.setInt16(pcmByteCursor, Math.round(s * 32767), true);
        pcmByteCursor += 2;
      }
    }
    frameCursor += frameCount;
  }
  return out;
}

/**
 * Decode an `MPK1` container into an in-WASM `MUJP` stereo Int16 PCM bank in small batches
 * so decoding never blocks UI frames or audio playback.
 */
export async function decodeMpk1ToMujp(arrayBuffer, decodeAudioFn, options = {}) {
  const pack = parseMpk1(arrayBuffer);
  const targetRate = options.targetSampleRate || pack.sampleRate || 32000;
  const concurrency = Math.max(1, Math.min(12, options.concurrency || 6));
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;

  const decodedZones = new Array(pack.zones.length);
  let decodedCount = 0;
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < pack.zones.length) {
      const idx = nextIdx++;
      const z = pack.zones[idx];
      // Copy slice into a standalone ArrayBuffer because Web Audio decodeAudioData detaches its input
      const copy = z.audioBytes.slice().buffer;
      const audioBuf = await decodeAudioFn(copy);
      const srcRate = audioBuf.sampleRate || targetRate;
      const rawL = audioBuf.getChannelData(0);
      const rawR = audioBuf.numberOfChannels > 1 ? audioBuf.getChannelData(1) : rawL;
      const left = resampleChannelLinear(rawL, srcRate, targetRate);
      const right = rawR === rawL ? left : resampleChannelLinear(rawR, srcRate, targetRate);
      decodedZones[idx] = {
        rootPitch: z.rootPitch,
        keyLo: z.keyLo,
        keyHi: z.keyHi,
        velLo: z.velLo,
        velHi: z.velHi,
        gainCb: z.gainCb,
        releaseMs: 0,
        left,
        right,
      };
      decodedCount++;
      if (onProgress) onProgress({ decoded: decodedCount, total: pack.zones.length });
    }
  }

  const workers = [];
  const workerCount = Math.min(concurrency, pack.zones.length);
  for (let w = 0; w < workerCount; w++) workers.push(worker());
  await Promise.all(workers);

  const mujpBytes = packMujp(decodedZones, targetRate, 2);
  return {
    mujpBytes,
    zones: decodedZones.length,
    sampleRate: targetRate,
    meta: pack.meta,
  };
}

// --- Pure-Pion WebAssembly 16-Channel GM + SoundFont2 + Multi-Velocity Piano Synthesizer ---

export class MujicaPianoSynth {
  constructor(options = {}) {
    this.engine = "pion-wasm";
    this.ctx = null;
    this.workletNode = null;
    this.fallbackNode = null;
    this.masterNode = null;
    this._iosUnlocked = false;
    this._fallbackRt = null;
    this._fallbackExp = null;
    this._fallbackCachedBuf = null;
    this._fallbackOutL = null;
    this._fallbackOutR = null;

    this._booting = false;
    this._ready = false;
    this._wasmUrl = options.wasmUrl || new URL("./mujica_synth.wasm", import.meta.url).href;
    this._workletUrl = options.workletUrl || new URL("./mujica_synth_worklet.mjs", import.meta.url).href;
    this._wasmBytesPromise = null;

    this._queue = [];
    this._sf2Raw = null; // { bytes: Uint8Array, name: string, presets: number }
    this._sf2Sent = false;
    this.sf2 = null; // Public status descriptor `{ fileName, presets }`
    this._pianoRaw = null; // { bytes: Uint8Array, name: string, zones: number, meta: object }
    this._pianoSent = false;
    this._pianoLoadPromise = null;
    this._pianoLoadUrl = null;
    this._pianoLoadGen = 0;
    this.pianoPack = null; // Public status descriptor `{ name, zones, state, meta }`
    this.masterPct = 85;
    this.channels = Array.from({ length: 16 }, (_, i) => ({
      bank: i === 9 ? 128 : 0,
      program: 0,
      volPct: 100,
      ccVol: 127,
      pan: 0.0,
      expression: 127,
      reverb: 32,
      sustain: false,
    }));
    this._pianoParams = new Map();
    this.midiBridge = null;
    this.onStatus = null;

    // Eagerly prefetch the tiny 62 KB Pion WASM binary in browser environments
    if (typeof globalThis.fetch === "function" && typeof globalThis.window !== "undefined") {
      this._prefetchWasm();
    }
  }

  _prefetchWasm() {
    if (!this._wasmBytesPromise) {
      this._wasmBytesPromise = fetch(this._wasmUrl)
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status} fetching ${this._wasmUrl}`);
          return r.arrayBuffer();
        })
        .catch((err) => {
          this._wasmBytesPromise = null;
          throw err;
        });
    }
    return this._wasmBytesPromise;
  }

  _kickAudioSession(ctx) {
    if (!ctx) return;
    // Resume both standard "suspended" and iOS Safari's non-standard "interrupted" state
    if (ctx.state !== "running" && ctx.state !== "closed") {
      try {
        const p = ctx.resume();
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {}
    }
    // Kick iOS Safari hardware audio session synchronously inside the user gesture
    if (!this._iosUnlocked && typeof ctx.createBuffer === "function" && typeof ctx.createBufferSource === "function") {
      try {
        const buf = ctx.createBuffer(1, 1, ctx.sampleRate || 44100);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.masterNode || ctx.destination);
        src.start(0);
        this._iosUnlocked = true;
      } catch {}
    }
  }

  ensure() {
    if (this.ctx) {
      this._kickAudioSession(this.ctx);
      if (!this._ready && !this._booting) this._bootAudioEngine(this.ctx);
      return this.ctx;
    }
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    const ctx = new AC({ latencyHint: "interactive" });
    this.ctx = ctx;
    // Keep a live GainNode attached synchronously during the user gesture
    if (typeof ctx.createGain === "function") {
      try {
        const master = ctx.createGain();
        master.gain.value = 1.0;
        master.connect(ctx.destination);
        this.masterNode = master;
      } catch {}
    }
    this._kickAudioSession(ctx);
    this._bootAudioEngine(ctx);
    return ctx;
  }

  async _bootAudioEngine(ctx) {
    if (this._booting || this._ready) return;
    this._booting = true;
    try {
      const wasmBytes = await this._prefetchWasm();
      if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
        try {
          await this._startWorklet(ctx, wasmBytes);
          return;
        } catch (workletErr) {
          if (this.workletNode) {
            try { this.workletNode.disconnect(); } catch {}
            this.workletNode = null;
          }
          console.warn("Pion AudioWorklet unavailable, falling back to main-thread Pion WASM:", workletErr);
        }
      }
      await this._startScriptProcessorFallback(ctx, wasmBytes);
    } catch (err) {
      console.error("Failed to initialize Pion WASM synthesizer:", err);
      if (this.onStatus) this.onStatus(`Pion WASM synth error: ${err?.message || err}`);
    } finally {
      this._booting = false;
    }
  }

  async _startWorklet(ctx, wasmBytes) {
    await ctx.audioWorklet.addModule(this._workletUrl);
    const node = new AudioWorkletNode(ctx, "mujica-pion-synth", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    node.connect(this.masterNode || ctx.destination);
    this.workletNode = node;
    this.engine = "pion-wasm-worklet";

    await new Promise((resolve, reject) => {
      const onMsg = (ev) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === "ready") {
          this._ready = true;
          this._syncInitialState();
          resolve();
        } else if (msg.type === "sf2Loaded") {
          if (this.sf2) this.sf2.presets = msg.presets;
          if (this.onStatus && msg.presets > 0) {
            this.onStatus(`SF2 ready: ${msg.name} (${msg.presets} presets · Pion WASM)`);
          }
        } else if (msg.type === "pianoLoaded") {
          if (this.pianoPack) {
            this.pianoPack.zones = msg.zones;
            this.pianoPack.state = msg.zones > 0 ? "ready" : "error";
          }
          if (this.onStatus && msg.zones > 0) {
            this.onStatus(`Piano HD ready: ${msg.name} (${msg.zones} stereo zones · Pion WASM)`);
          }
        } else if (msg.type === "error") {
          console.error("[mujica-pion-synth worklet]", msg.message);
          if (!this._ready) reject(new Error(msg.message));
        }
      };
      node.port.onmessage = onMsg;
      const copy = wasmBytes.slice(0);
      node.port.postMessage({ type: "init", wasmBytes: copy }, [copy]);
    });
  }

  async _startScriptProcessorFallback(ctx, wasmBytes) {
    const rtUrl = new URL("./pion_synth_rt.mjs", import.meta.url).href;
    const { createPionRuntime } = await import(rtUrl);
    const rt = createPionRuntime({
      print: () => {},
      println: () => {},
      eprintln: (s) => console.error("[mujica-pion-synth]", s),
    });
    if (rt.imports && rt.imports.pion_rt) {
      if (!rt.imports.pion_rt.invar_hostapi_in_render_wake) {
        rt.imports.pion_rt.invar_hostapi_in_render_wake = () => 0;
      }
      if (!rt.imports.pion_rt.invar_hostapi_call_native_wake) {
        rt.imports.pion_rt.invar_hostapi_call_native_wake = () => 0;
      }
    }
    const { instance } = await WebAssembly.instantiate(wasmBytes, rt.imports);
    const exp = instance.exports;
    rt.bindExports(exp);
    if (typeof exp.main === "function") exp.main(0, 0n);
    else if (typeof exp._start === "function") exp._start();
    exp.synth_init(ctx.sampleRate);

    this._fallbackRt = rt;
    this._fallbackExp = exp;
    this._fallbackCachedBuf = null;
    this.engine = "pion-wasm-fallback";

    const sp = ctx.createScriptProcessor(512, 0, 2);
    sp.onaudioprocess = (ev) => {
      const outL = ev.outputBuffer.getChannelData(0);
      const outR = ev.outputBuffer.getChannelData(1);
      const frames = outL.length;
      const rendered = exp.synth_render(frames);
      const mem = exp.memory || (typeof rt.getMemory === "function" ? rt.getMemory() : null);
      if (!mem) return;
      if (mem.buffer !== this._fallbackCachedBuf) {
        this._fallbackCachedBuf = mem.buffer;
        this._fallbackOutL = new Float64Array(mem.buffer, Number(exp.synth_out_left_ptr()), 512);
        this._fallbackOutR = new Float64Array(mem.buffer, Number(exp.synth_out_right_ptr()), 512);
      }
      const n = rendered < frames ? rendered : frames;
      for (let i = 0; i < n; i++) {
        outL[i] = this._fallbackOutL[i];
        outR[i] = this._fallbackOutR[i];
      }
    };
    sp.connect(this.masterNode || ctx.destination);
    this.fallbackNode = sp;
    this._ready = true;
    this._syncInitialState();
  }

  _syncInitialState() {
    // 1. Master & channel state
    this._sendImmediate({ type: "master", pct: this.masterPct });
    for (let ch = 0; ch < 16; ch++) {
      const c = this.channels[ch];
      this._sendImmediate({ type: "prog", ch, bank: c.bank, prog: c.program });
      this._sendImmediate({ type: "vol", ch, pct: c.volPct });
      if (c.ccVol !== 127) {
        this._sendImmediate({ type: "cc", ch, cc: 7, val: c.ccVol });
      }
      if (c.pan !== 0) {
        this._sendImmediate({ type: "cc", ch, cc: 10, val: Math.round(c.pan * 63 + 64) });
      }
      if (c.expression !== 127) {
        this._sendImmediate({ type: "cc", ch, cc: 11, val: c.expression });
      }
      if (c.reverb !== 32) {
        this._sendImmediate({ type: "cc", ch, cc: 91, val: c.reverb });
      }
      if (c.sustain) {
        this._sendImmediate({ type: "cc", ch, cc: 64, val: 127 });
      }
    }
    // 2. Pending SoundFont2 binary & Dedicated Multi-Velocity Piano Pack
    if (this._sf2Raw && !this._sf2Sent) {
      this._pushSf2ToEngine(this._sf2Raw.bytes, this._sf2Raw.name);
    }
    if (this._pianoRaw && !this._pianoSent) {
      this._pushPianoToEngine(this._pianoRaw.bytes, this._pianoRaw.name);
    }
    if (this._pianoParams && this._pianoParams.size > 0) {
      for (const [id, val] of this._pianoParams.entries()) {
        this._sendImmediate({ type: "pianoParam", id: id | 0, val: val | 0 });
      }
    }
    // 3. Flush queued note/control commands
    const q = this._queue;
    this._queue = [];
    for (const msg of q) this._sendImmediate(msg);
  }

  _getFallbackMemory() {
    if (this._fallbackExp && this._fallbackExp.memory) return this._fallbackExp.memory;
    if (this._fallbackRt && typeof this._fallbackRt.getMemory === "function") {
      return this._fallbackRt.getMemory();
    }
    return null;
  }

  _pushSf2ToEngine(u8, name) {
    this._sf2Sent = true;
    if (this.workletNode) {
      const copy = u8.slice().buffer;
      this.workletNode.port.postMessage({ type: "sf2", buffer: copy, name }, [copy]);
      return;
    }
    if (this._fallbackRt && this._fallbackExp) {
      const ptr = this._fallbackRt.imports.pion_rt.pion_ptr_alloc(BigInt(u8.length));
      const mem = this._getFallbackMemory();
      new Uint8Array(mem.buffer, Number(ptr), u8.length).set(u8);
      const presets = this._fallbackExp.synth_load_sf2(ptr, u8.length);
      this._fallbackCachedBuf = null;
      if (this.sf2) this.sf2.presets = presets;
      if (this.onStatus && presets > 0) {
        this.onStatus(`SF2 ready: ${name} (${presets} presets · Pion WASM)`);
      }
    }
  }

  _pushPianoToEngine(u8, name) {
    this._pianoSent = true;
    if (this.workletNode) {
      const copy = u8.slice().buffer;
      this.workletNode.port.postMessage({ type: "piano", buffer: copy, name }, [copy]);
      return;
    }
    if (this._fallbackRt && this._fallbackExp && typeof this._fallbackExp.synth_load_piano === "function") {
      const ptr = this._fallbackRt.imports.pion_rt.pion_ptr_alloc(BigInt(u8.length));
      const mem = this._getFallbackMemory();
      new Uint8Array(mem.buffer, Number(ptr), u8.length).set(u8);
      const zones = this._fallbackExp.synth_load_piano(ptr, u8.length);
      this._fallbackCachedBuf = null;
      if (this.pianoPack) {
        this.pianoPack.zones = zones;
        this.pianoPack.state = zones > 0 ? "ready" : "error";
      }
      if (this.onStatus && zones > 0) {
        this.onStatus(`Piano HD ready: ${name} (${zones} stereo zones · Pion WASM)`);
      }
    }
  }

  _send(msg) {
    if (this._ready) {
      this._sendImmediate(msg);
    } else {
      if (msg.type === "panic") {
        // Drop queued noteOn/noteOff before panic
        this._queue = this._queue.filter((m) => m.type !== "on" && m.type !== "off");
      }
      if (this._queue.length < 512) this._queue.push(msg);
    }
  }

  _sendImmediate(msg) {
    if (this.workletNode) {
      this.workletNode.port.postMessage(msg);
      return;
    }
    const exp = this._fallbackExp;
    if (!exp) return;
    switch (msg.type) {
      case "on":
        exp.synth_note_on(msg.ch | 0, msg.pitch | 0, msg.vel | 0);
        break;
      case "off":
        exp.synth_note_off(msg.ch | 0, msg.pitch | 0);
        break;
      case "cc":
        exp.synth_cc(msg.ch | 0, msg.cc | 0, msg.val | 0);
        break;
      case "prog":
        exp.synth_prog(msg.ch | 0, msg.bank | 0, msg.prog | 0);
        break;
      case "vol":
        exp.synth_track_vol(msg.ch | 0, msg.pct | 0);
        break;
      case "master":
        exp.synth_master_vol(msg.pct | 0);
        break;
      case "pianoParam":
        if (typeof exp.synth_piano_param === "function") {
          exp.synth_piano_param(msg.id | 0, msg.val | 0);
        }
        break;
      case "click":
        exp.synth_click(msg.accent ? 1 : 0);
        break;
      case "panic":
        exp.synth_panic();
        break;
      case "clearSf2":
        exp.synth_init(this.ctx ? this.ctx.sampleRate : 48000);
        this._fallbackCachedBuf = null;
        break;
      case "clearPiano":
        if (typeof exp.synth_clear_piano === "function") {
          exp.synth_clear_piano();
        }
        break;
      default:
        break;
    }
  }

  loadSoundFont(arrayBuffer, fileName = "Custom.sf2") {
    const { bytes, presets } = quickValidateSf2(arrayBuffer);
    this._sf2Raw = { bytes: bytes.slice(), name: fileName, presets };
    this._sf2Sent = false;
    this.sf2 = { fileName, presets };
    if (this._ready) {
      this._pushSf2ToEngine(this._sf2Raw.bytes, fileName);
    } else if (this.onStatus) {
      this.onStatus(`SF2 loaded: ${fileName} (${presets} presets · Pion WASM)`);
    }
    return { name: fileName, presets, engine: this.engine };
  }

  clearSoundFont() {
    this._sf2Raw = null;
    this._sf2Sent = false;
    this.sf2 = null;
    if (this._ready) {
      this._sendImmediate({ type: "clearSf2" });
      this._pianoSent = false;
      this._syncInitialState();
    }
  }

  /**
   * Decode a compressed `MPK1` multi-velocity stereo piano pack and upload the resulting
   * `MUJP` stereo Int16 PCM bank into the Pion WASM synthesizer without blocking audio.
   */
  async loadPianoPack(arrayBuffer, fileName = "Salamander Grand Piano", options = {}) {
    const gen = options._gen ?? ++this._pianoLoadGen;
    if (options._gen === undefined) {
      this._pianoLoadPromise = null;
      this._pianoLoadUrl = null;
    }
    let tempDecodeCtx = null;
    let shouldCloseTempCtx = false;
    const decodeAudioFn =
      typeof options.decodeAudioData === "function"
        ? options.decodeAudioData
        : (buf) => {
            let decodeCtx = this.ctx;
            if (!decodeCtx || typeof decodeCtx.decodeAudioData !== "function") {
              if (!tempDecodeCtx) {
                const OfflineAC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
                const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
                if (OfflineAC) {
                  tempDecodeCtx = new OfflineAC(2, 1, 32000);
                } else if (AC) {
                  tempDecodeCtx = new AC();
                  shouldCloseTempCtx = typeof tempDecodeCtx.close === "function";
                }
              }
              decodeCtx = tempDecodeCtx;
            }
            if (!decodeCtx || typeof decodeCtx.decodeAudioData !== "function") {
              return Promise.reject(new Error("Web Audio decodeAudioData is unavailable"));
            }
            return decodeCtx.decodeAudioData(buf);
          };

    if (gen === this._pianoLoadGen) {
      this.pianoPack = { name: fileName, zones: 0, state: "decoding", meta: {} };
    }
    let decoded;
    try {
      decoded = await decodeMpk1ToMujp(arrayBuffer, decodeAudioFn, {
        concurrency: options.concurrency || 6,
        onProgress: options.onProgress,
      });
    } catch (err) {
      if (gen === this._pianoLoadGen) {
        this.pianoPack = {
          name: fileName,
          zones: 0,
          state: "error",
          meta: {},
          error: String(err?.message || err),
        };
      }
      throw err;
    } finally {
      if (shouldCloseTempCtx && tempDecodeCtx) {
        tempDecodeCtx.close().catch(() => {});
      }
    }
    if (gen !== this._pianoLoadGen) {
      return {
        name: (decoded.meta && decoded.meta.name) || fileName,
        zones: 0,
        sampleRate: decoded.sampleRate,
        pcmBytes: 0,
        engine: this.engine,
        cancelled: true,
      };
    }
    const displayName = (decoded.meta && decoded.meta.name) || fileName;
    this._pianoRaw = {
      bytes: decoded.mujpBytes,
      name: displayName,
      zones: decoded.zones,
      meta: decoded.meta || {},
    };
    this._pianoSent = false;
    this.pianoPack = {
      name: displayName,
      zones: decoded.zones,
      state: this._ready ? "loading" : "ready",
      meta: decoded.meta || {},
    };
    if (this._ready) {
      this._pushPianoToEngine(this._pianoRaw.bytes, displayName);
    } else if (this.onStatus) {
      this.onStatus(`Piano HD ready: ${displayName} (${decoded.zones} stereo zones · Pion WASM)`);
    }
    return {
      name: displayName,
      zones: decoded.zones,
      sampleRate: decoded.sampleRate,
      pcmBytes: decoded.mujpBytes.byteLength,
      engine: this.engine,
    };
  }

  /**
   * Lazy-load an `MPK1` piano pack from a URL with Cache API persistence and deduplication.
   * Safe to call in the background while A320U.sf2 handles immediate playback.
   */
  loadPianoPackFromUrl(url, options = {}) {
    if (this._pianoLoadPromise && this._pianoLoadUrl === url) {
      return this._pianoLoadPromise;
    }
    const name = options.name || "Salamander Grand Piano";
    const gen = ++this._pianoLoadGen;
    this._pianoLoadUrl = url;
    const promise = (async () => {
      this.pianoPack = { name, zones: 0, state: "downloading", meta: {} };
      let buf = null;
      const cacheStorage = typeof globalThis.caches !== "undefined" ? globalThis.caches : null;
      let cache = null;
      if (cacheStorage && options.cache !== false) {
        try {
          cache = await cacheStorage.open(PIANO_PACK_CACHE_NAME);
          const cached = await cache.match(url);
          if (cached && cached.ok) {
            buf = await cached.arrayBuffer();
          }
        } catch {
          cache = null;
          buf = null;
        }
      }
      if (!buf) {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${url}`);
        const clone = cache ? resp.clone() : null;
        buf = await resp.arrayBuffer();
        if (cache && clone) cache.put(url, clone).catch(() => {});
      }
      if (gen !== this._pianoLoadGen) {
        return { name, zones: 0, sampleRate: 0, pcmBytes: 0, engine: this.engine, cancelled: true };
      }
      return await this.loadPianoPack(buf, name, { ...options, _gen: gen });
    })().catch((err) => {
      if (gen === this._pianoLoadGen) {
        this._pianoLoadPromise = null;
        this._pianoLoadUrl = null;
        this.pianoPack = { name, zones: 0, state: "error", meta: {}, error: String(err?.message || err) };
      }
      throw err;
    });
    this._pianoLoadPromise = promise;
    return promise;
  }

  clearPianoPack() {
    this._pianoLoadGen += 1;
    this._pianoRaw = null;
    this._pianoSent = false;
    this._pianoLoadPromise = null;
    this._pianoLoadUrl = null;
    this.pianoPack = null;
    if (this._ready) {
      this._sendImmediate({ type: "clearPiano" });
    }
  }

  setProgram(channel, bank, program) {
    const chIdx = channel & 15;
    const ch = this.channels[chIdx];
    ch.bank = bank & 127;
    ch.program = program & 127;
    if (this.midiBridge) this.midiBridge.sendOut([0xC0 | chIdx, ch.program]);
    this._send({ type: "prog", ch: chIdx, bank: chIdx === 9 ? 128 : ch.bank, prog: ch.program });
  }

  setChannelVolume(channel, pct) {
    const chIdx = channel & 15;
    const clamped = Math.max(0, Math.min(150, Math.round(pct)));
    this.channels[chIdx].volPct = clamped;
    this._send({ type: "vol", ch: chIdx, pct: clamped });
  }

  setChannelPan(channel, panVal) {
    const chIdx = channel & 15;
    const clamped = Math.max(-1, Math.min(1, panVal));
    this.channels[chIdx].pan = clamped;
    this._send({ type: "cc", ch: chIdx, cc: 10, val: Math.round(clamped * 63 + 64) });
  }

  setMasterVolume(pct) {
    const clamped = Math.max(0, Math.min(150, Math.round(pct)));
    this.masterPct = clamped;
    this._send({ type: "master", pct: clamped });
  }

  controlChange(channel, controller, value) {
    const chIdx = channel & 15;
    const cc = controller & 127;
    const v = value & 127;
    if (this.midiBridge) this.midiBridge.sendOut([0xB0 | chIdx, cc, v]);
    const ch = this.channels[chIdx];
    if (cc === 64) {
      ch.sustain = v >= 64;
    } else if (cc === 7) {
      ch.ccVol = v;
    } else if (cc === 10) {
      ch.pan = (v - 64) / 63;
    } else if (cc === 11) {
      ch.expression = v;
    } else if (cc === 91) {
      ch.reverb = v;
    } else if (cc === 0) {
      ch.bank = v;
    } else if (cc === 121) {
      ch.ccVol = 127;
      ch.pan = 0.0;
      ch.expression = 127;
      ch.reverb = 32;
      ch.sustain = false;
    }
    this._send({ type: "cc", ch: chIdx, cc, val: v });
  }

  setSustain(down, channel = 0) {
    const chIdx = channel & 15;
    const v = down ? 127 : 0;
    this.channels[chIdx].sustain = !!down;
    this._send({ type: "cc", ch: chIdx, cc: 64, val: v });
  }

  metronomeClick(accent = false) {
    this.ensure();
    this._send({ type: "click", accent: !!accent });
  }

  noteOn(pitch, vel, channel = 0) {
    const chIdx = channel & 15;
    const p = pitch & 127;
    const v = Math.max(0, Math.min(127, vel ?? 96));
    if (this.midiBridge) this.midiBridge.sendOut([0x90 | chIdx, p, v]);
    this.ensure();
    this._send({ type: "on", ch: chIdx, pitch: p, vel: v });
  }

  noteOff(pitch, channel = 0) {
    const chIdx = channel & 15;
    const p = pitch & 127;
    if (this.midiBridge) this.midiBridge.sendOut([0x80 | chIdx, p, 0]);
    this._send({ type: "off", ch: chIdx, pitch: p });
  }

  panic() {
    for (let i = 0; i < 16; i++) {
      this.channels[i].sustain = false;
      if (this.midiBridge) this.midiBridge.sendOut([0xB0 | i, 123, 0]);
    }
    this._send({ type: "panic" });
  }

  setPianoParam(id, val) {
    const pid = id | 0;
    const v = val | 0;
    if (pid === 0) {
      this._pianoParams.clear();
    }
    this._pianoParams.set(pid, v);
    this._send({ type: "pianoParam", id: pid, val: v });
  }

  handleLog(line) {
    if (typeof line !== "string") return false;
    if (line.startsWith(SETTINGS_SAVE_PREFIX)) {
      saveStudioSettings(line.slice(SETTINGS_SAVE_PREFIX.length));
      return true;
    }
    if (line.startsWith(MIDI_CTL_PREFIX)) {
      const rest = line.slice(MIDI_CTL_PREFIX.length);
      if (this.midiBridge) {
        if (rest === "REFRESH") this.midiBridge.init();
        else if (rest.startsWith("IN:")) this.midiBridge.selectInput(rest.slice(3));
        else if (rest.startsWith("OUT:")) this.midiBridge.selectOutput(rest.slice(4));
      }
      return true;
    }
    const cmd = parseAudioWire(line);
    if (!cmd) return false;
    if (cmd.type === "ON") this.noteOn(cmd.pitch, cmd.velocity, cmd.channel);
    else if (cmd.type === "OFF") this.noteOff(cmd.pitch, cmd.channel);
    else if (cmd.type === "CC") this.controlChange(cmd.channel, cmd.controller, cmd.value);
    else if (cmd.type === "PROG") this.setProgram(cmd.channel, cmd.bank, cmd.program);
    else if (cmd.type === "VOL") this.setChannelVolume(cmd.channel, cmd.pct);
    else if (cmd.type === "MASTER") this.setMasterVolume(cmd.pct);
    else if (cmd.type === "PIANO") this.setPianoParam(cmd.id, cmd.val);
    else if (cmd.type === "CLICK") this.metronomeClick(cmd.accent);
    else if (cmd.type === "PANIC") this.panic();
    return true;
  }
}

// --- WebMIDI Hardware Piano & Controller Bridge ---

export class MujicaMidiBridge {
  constructor(synth, onMidiMessage = null, onDevicesChanged = null) {
    this.synth = synth;
    this.onMidiMessage = onMidiMessage;
    this.onDevicesChanged = onDevicesChanged;
    this.access = null;
    this.selectedInName = "";
    this.selectedOutName = "";
    this.activeOut = null;
    if (synth) synth.midiBridge = this;
  }

  async init() {
    if (!globalThis.navigator || typeof navigator.requestMIDIAccess !== "function") {
      return { supported: false, inputs: [], outputs: [] };
    }
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
      this.access.onstatechange = () => this._bind();
      return this._bind();
    } catch {
      return { supported: false, inputs: [], outputs: [] };
    }
  }

  _bind() {
    if (!this.access) return { supported: false, inputs: [], outputs: [] };
    const inputs = [];
    for (const input of this.access.inputs.values()) {
      inputs.push(input.name || input.id);
      const match = !this.selectedInName || this.selectedInName === "All" || input.name === this.selectedInName;
      input.onmidimessage = match ? (ev) => this._handleIncoming(ev.data) : null;
    }
    const outputs = [];
    this.activeOut = null;
    for (const output of this.access.outputs.values()) {
      outputs.push(output.name || output.id);
      if (this.selectedOutName && output.name === this.selectedOutName) {
        this.activeOut = output;
      }
    }
    const info = { supported: true, inputs, outputs };
    if (this.onDevicesChanged) this.onDevicesChanged(info);
    return info;
  }

  selectInput(name) {
    this.selectedInName = name || "";
    return this._bind();
  }

  selectOutput(name) {
    this.selectedOutName = name || "";
    return this._bind();
  }

  sendOut(bytes) {
    if (this.activeOut) {
      try { this.activeOut.send(bytes); } catch {}
    }
  }

  _handleIncoming(data) {
    if (!data || data.length < 2) return;
    const status = data[0];
    const kind = status & 0xF0;
    const ch = status & 0x0F;
    const d1 = data[1] & 0x7F;
    const d2 = data.length > 2 ? data[2] & 0x7F : 0;
    if (kind === 0x90 && d2 > 0) {
      if (this.synth) this.synth.noteOn(d1, d2, ch);
      if (this.onMidiMessage) this.onMidiMessage({ type: "ON", channel: ch, pitch: d1, velocity: d2 });
    } else if (kind === 0x80 || (kind === 0x90 && d2 === 0)) {
      if (this.synth) this.synth.noteOff(d1, ch);
      if (this.onMidiMessage) this.onMidiMessage({ type: "OFF", channel: ch, pitch: d1 });
    } else if (kind === 0xB0) {
      if (this.synth) this.synth.controlChange(ch, d1, d2);
      if (this.onMidiMessage) this.onMidiMessage({ type: "CC", channel: ch, controller: d1, value: d2 });
    }
  }
}

export function saveStudioSettings(jsonStr) {
  try {
    if (globalThis.localStorage) localStorage.setItem(SETTINGS_STORAGE_KEY, jsonStr);
  } catch {}
}

export function loadStudioSettings() {
  try {
    return globalThis.localStorage ? localStorage.getItem(SETTINGS_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}
