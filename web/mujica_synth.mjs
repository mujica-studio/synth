// Standalone Polyphonic Web Audio Concert Grand Synthesizer for Mujica Studio.
// Consumes the structured `__MUJICA_AUDIO__:` wire protocol emitted by `mujica_synth`.

export const AUDIO_WIRE_PREFIX = "__MUJICA_AUDIO__:";

export function midiToHz(pitch) {
  return 440 * Math.pow(2, (pitch - 69) / 12);
}

export function parseAudioWire(line) {
  if (typeof line !== "string" || !line.startsWith(AUDIO_WIRE_PREFIX)) return null;
  const parts = line.slice(AUDIO_WIRE_PREFIX.length).split(":");
  const kind = (parts[0] || "").toUpperCase();
  if (kind === "ON") {
    return { type: "ON", pitch: parseInt(parts[1], 10) || 60, velocity: parseInt(parts[2], 10) || 96 };
  }
  if (kind === "OFF") {
    return { type: "OFF", pitch: parseInt(parts[1], 10) || 60 };
  }
  if (kind === "SUSTAIN") {
    return { type: "SUSTAIN", down: parts[1] === "1" || parts[1] === "true" };
  }
  if (kind === "PANIC" || kind === "ALLOFF") {
    return { type: "PANIC" };
  }
  return null;
}

export class MujicaPianoSynth {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.reverb = null;
    this.active = new Map();     // pitch -> voice
    this.sustained = new Set();  // pitches held by damper pedal
    this.sustain = false;
  }

  ensure() {
    if (this.ctx) {
      if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
      return this.ctx;
    }
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    const ctx = new AC();
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 18;
    comp.ratio.value = 4;
    comp.attack.value = 0.003;
    comp.release.value = 0.22;

    const master = ctx.createGain();
    master.gain.value = 0.72;
    master.connect(comp);
    comp.connect(ctx.destination);

    // Subtle stereo algorithmic concert-hall impulse response (1.55s)
    const convolver = ctx.createConvolver();
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * 1.55);
    const ir = ctx.createBuffer(2, len, sr);
    for (let ch = 0; ch < 2; ch++) {
      const data = ir.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const t = i / len;
        const env = Math.pow(1 - t, 3.2) * (i < sr * 0.015 ? i / (sr * 0.015) : 1);
        const n = (Math.random() * 2 - 1) * env;
        lp = lp * 0.72 + n * 0.28;
        data[i] = lp * 0.45;
      }
    }
    convolver.buffer = ir;
    const wet = ctx.createGain();
    wet.gain.value = 0.24;
    convolver.connect(wet);
    wet.connect(master);

    this.ctx = ctx;
    this.master = master;
    this.reverb = convolver;
    return ctx;
  }

  noteOn(pitch, vel) {
    const ctx = this.ensure();
    if (!ctx) return;
    this.stopVoice(pitch, 0.025);
    this.sustained.delete(pitch);

    const now = ctx.currentTime;
    const freq = midiToHz(pitch);
    const v = Math.max(0.08, Math.min(1.0, (vel || 96) / 127));
    const amp = 0.24 * Math.pow(v, 1.35) * Math.max(0.45, 1.15 - (pitch - 21) / 110);

    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    const bright = Math.min(12500, freq * (2.6 + v * 6.5));
    filter.frequency.setValueAtTime(bright, now);
    filter.frequency.exponentialRampToValueAtTime(Math.max(240, freq * 1.6), now + 1.8);
    filter.Q.value = 0.7;

    const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (pan) {
      pan.pan.value = Math.max(-0.55, Math.min(0.55, ((pitch - 60) / 44) * 0.55));
    }

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(amp, now + 0.006);
    const decayTime = Math.max(1.2, 5.2 - (pitch - 21) * 0.042);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0008, amp * 0.14), now + decayTime);

    const o1 = ctx.createOscillator();
    o1.type = "triangle";
    o1.frequency.setValueAtTime(freq, now);

    const o2 = ctx.createOscillator();
    o2.type = "sawtooth";
    o2.frequency.setValueAtTime(freq * 1.0014, now);
    const g2 = ctx.createGain();
    g2.gain.value = 0.22;

    const o3 = ctx.createOscillator();
    o3.type = "sine";
    o3.frequency.setValueAtTime(freq * 2.0, now);
    const g3 = ctx.createGain();
    g3.gain.setValueAtTime(0.26 * v, now);
    g3.gain.exponentialRampToValueAtTime(0.015, now + 0.65);

    o1.connect(filter);
    o2.connect(g2); g2.connect(filter);
    o3.connect(g3); g3.connect(filter);

    filter.connect(env);
    if (pan) {
      env.connect(pan);
      pan.connect(this.master);
      pan.connect(this.reverb);
    } else {
      env.connect(this.master);
      env.connect(this.reverb);
    }

    o1.start(now); o2.start(now); o3.start(now);
    this.active.set(pitch, { o1, o2, o3, env, filter, pan, g2, g3 });
  }

  noteOff(pitch) {
    if (this.sustain) {
      if (this.active.has(pitch)) this.sustained.add(pitch);
      return;
    }
    this.stopVoice(pitch, 0.22);
  }

  setSustain(down) {
    this.sustain = !!down;
    if (!this.sustain) {
      for (const p of this.sustained) this.stopVoice(p, 0.24);
      this.sustained.clear();
    }
  }

  panic() {
    this.sustain = false;
    this.sustained.clear();
    for (const p of Array.from(this.active.keys())) this.stopVoice(p, 0.05);
  }

  stopVoice(pitch, rel = 0.2) {
    const voice = this.active.get(pitch);
    if (!voice || !this.ctx) return;
    this.active.delete(pitch);
    const now = this.ctx.currentTime;
    try {
      voice.env.gain.cancelScheduledValues(now);
      voice.env.gain.setValueAtTime(Math.max(0.0001, voice.env.gain.value), now);
      voice.env.gain.exponentialRampToValueAtTime(0.0001, now + rel);
      const stopAt = now + rel + 0.03;
      voice.o1.stop(stopAt);
      voice.o2.stop(stopAt);
      voice.o3.stop(stopAt);
    } catch {}
  }

  handleLog(line) {
    const cmd = parseAudioWire(line);
    if (!cmd) return false;
    if (cmd.type === "ON") this.noteOn(cmd.pitch, cmd.velocity);
    else if (cmd.type === "OFF") this.noteOff(cmd.pitch);
    else if (cmd.type === "SUSTAIN") this.setSustain(cmd.down);
    else if (cmd.type === "PANIC") this.panic();
    return true;
  }
}
