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

// --- Pure-Pion WebAssembly 16-Channel GM + SoundFont2 Synthesizer ---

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
    const rtUrl = new URL("./pion_wasm_rt_web.min.mjs", import.meta.url).href;
    const { createPionRuntime } = await import(rtUrl);
    const rt = createPionRuntime({
      print: () => {},
      println: () => {},
      eprintln: (s) => console.error("[mujica-pion-synth]", s),
    });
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
      const mem = rt.getMemory();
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
    // 2. Pending SoundFont2 binary
    if (this._sf2Raw && !this._sf2Sent) {
      this._pushSf2ToEngine(this._sf2Raw.bytes, this._sf2Raw.name);
    }
    // 3. Flush queued note/control commands
    const q = this._queue;
    this._queue = [];
    for (const msg of q) this._sendImmediate(msg);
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
      new Uint8Array(this._fallbackRt.getMemory().buffer, Number(ptr), u8.length).set(u8);
      const presets = this._fallbackExp.synth_load_sf2(ptr, u8.length);
      this._fallbackCachedBuf = null;
      if (this.sf2) this.sf2.presets = presets;
      if (this.onStatus && presets > 0) {
        this.onStatus(`SF2 ready: ${name} (${presets} presets · Pion WASM)`);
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
      this._syncInitialState();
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
