// AudioWorkletProcessor running Mujica Studio's pure-Pion WebAssembly SoundFont2 + Multi-Velocity Piano + GM Synthesizer.
// Zero JS DSP: all SF2 RIFF & MUJP stereo piano parsing, 64-voice polyphonic resampling, AHDSR envelopes,
// acoustic hammer-brightness filtering, stereo early reflections, and concert-hall Freeverb
// execute inside `mujica_synth.wasm` on the dedicated real-time audio rendering thread.

import { createPionRuntime } from "./pion_synth_rt.mjs";

class MujicaPionSynthProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._rt = null;
    this._exp = null;
    this._ready = false;
    this._pending = [];
    this._cachedBuf = null;
    this._outLView = null;
    this._outRView = null;
    this._outLPtr = 0;
    this._outRPtr = 0;
    this._blockCap = 512;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "init") {
        this._boot(msg.wasmBytes);
        return;
      }
      if (!this._ready) {
        if (msg.type === "sf2" || msg.type === "piano") {
          // Keep only the latest bank queued before boot completes
          this._pending = this._pending.filter((m) => m.type !== msg.type);
        }
        this._pending.push(msg);
        return;
      }
      this._dispatch(msg);
    };
  }

  _getMemory() {
    if (this._exp && this._exp.memory) return this._exp.memory;
    if (this._rt && typeof this._rt.getMemory === "function") return this._rt.getMemory();
    return null;
  }

  async _boot(wasmBytes) {
    try {
      const rt = createPionRuntime({
        print: () => {},
        println: () => {},
        eprintln: (s) => this.port.postMessage({ type: "error", message: String(s) }),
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
      exp.synth_init(sampleRate);

      this._rt = rt;
      this._exp = exp;
      this._cachedBuf = null;
      this._refreshViews();
      this._ready = true;

      // Flush any commands/SF2/piano pack queued during WASM instantiation
      const queued = this._pending;
      this._pending = [];
      for (const m of queued) this._dispatch(m);

      this.port.postMessage({ type: "ready", sampleRate });
    } catch (err) {
      this.port.postMessage({
        type: "error",
        message: err && err.message ? err.message : String(err),
      });
    }
  }

  _refreshViews() {
    if (!this._rt || !this._exp) return;
    const mem = this._getMemory();
    if (!mem) return;
    const buf = mem.buffer;
    if (buf !== this._cachedBuf) {
      this._cachedBuf = buf;
      this._outLPtr = Number(this._exp.synth_out_left_ptr());
      this._outRPtr = Number(this._exp.synth_out_right_ptr());
      this._outLView = new Float64Array(buf, this._outLPtr, this._blockCap);
      this._outRView = new Float64Array(buf, this._outRPtr, this._blockCap);
    }
  }

  _loadSf2(buffer, name) {
    try {
      const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      if (u8.length < 64) {
        this.port.postMessage({ type: "sf2Loaded", name, presets: 0 });
        return;
      }
      const ptr = this._rt.imports.pion_rt.pion_ptr_alloc(BigInt(u8.length));
      const mem = this._getMemory();
      new Uint8Array(mem.buffer, Number(ptr), u8.length).set(u8);
      const presets = this._exp.synth_load_sf2(ptr, u8.length);
      // Memory may have grown during SF2 allocation -> refresh Float64Array views
      this._cachedBuf = null;
      this._refreshViews();
      this.port.postMessage({ type: "sf2Loaded", name, presets });
    } catch (err) {
      this.port.postMessage({
        type: "error",
        message: `SF2 load failed (${name}): ${err && err.message ? err.message : String(err)}`,
      });
    }
  }

  _loadPiano(buffer, name) {
    try {
      if (typeof this._exp.synth_load_piano !== "function") {
        this.port.postMessage({ type: "pianoLoaded", name, zones: 0 });
        return;
      }
      const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      if (u8.length < 36) {
        this.port.postMessage({ type: "pianoLoaded", name, zones: 0 });
        return;
      }
      const ptr = this._rt.imports.pion_rt.pion_ptr_alloc(BigInt(u8.length));
      const mem = this._getMemory();
      new Uint8Array(mem.buffer, Number(ptr), u8.length).set(u8);
      const zones = this._exp.synth_load_piano(ptr, u8.length);
      // Memory may have grown during MUJP allocation -> refresh Float64Array views
      this._cachedBuf = null;
      this._refreshViews();
      this.port.postMessage({ type: "pianoLoaded", name, zones });
    } catch (err) {
      this.port.postMessage({ type: "pianoLoaded", name, zones: 0 });
      this.port.postMessage({
        type: "error",
        message: `Piano pack load failed (${name}): ${err && err.message ? err.message : String(err)}`,
      });
    }
  }

  _dispatch(msg) {
    const exp = this._exp;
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
      case "sf2":
        this._loadSf2(msg.buffer, msg.name || "Custom.sf2");
        break;
      case "clearSf2":
        exp.synth_init(sampleRate);
        this._cachedBuf = null;
        this._refreshViews();
        break;
      case "piano":
        this._loadPiano(msg.buffer, msg.name || "Salamander Grand Piano");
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

  process(_inputs, outputs) {
    if (!this._ready || !this._exp) return true;
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const frames = outL.length;
    if (frames <= 0) return true;

    const rendered = this._exp.synth_render(frames);
    this._refreshViews();
    const srcL = this._outLView;
    const srcR = this._outRView;
    if (!srcL || !srcR) return true;

    const n = rendered < frames ? rendered : frames;
    if (outR) {
      for (let i = 0; i < n; i++) {
        outL[i] = srcL[i];
        outR[i] = srcR[i];
      }
    } else {
      for (let i = 0; i < n; i++) {
        outL[i] = 0.5 * (srcL[i] + srcR[i]);
      }
    }
    return true;
  }
}

registerProcessor("mujica-pion-synth", MujicaPionSynthProcessor);
