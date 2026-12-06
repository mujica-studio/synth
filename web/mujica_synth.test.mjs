import test from "node:test";
import assert from "node:assert/strict";
import { midiToHz, parseAudioWire, MujicaPianoSynth } from "./mujica_synth.mjs";

test("midiToHz maps A4=440Hz and middle C=261.63Hz", () => {
  assert.equal(Math.round(midiToHz(69) * 100) / 100, 440);
  assert.equal(Math.round(midiToHz(60) * 100) / 100, 261.63);
});

test("parseAudioWire decodes ON/OFF/CC/SUSTAIN/PROG/VOL/MASTER/CLICK/PANIC and ignores unrelated logs", () => {
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:ON:60:100"), { type: "ON", channel: 0, pitch: 60, velocity: 100 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:ON:2:64:110"), { type: "ON", channel: 2, pitch: 64, velocity: 110 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:off:60"), { type: "OFF", channel: 0, pitch: 60 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:OFF:2:64"), { type: "OFF", channel: 2, pitch: 64 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:SUSTAIN:1"), { type: "CC", channel: 0, controller: 64, value: 127 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:SUSTAIN:0"), { type: "CC", channel: 0, controller: 64, value: 0 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:CC:1:91:80"), { type: "CC", channel: 1, controller: 91, value: 80 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:PROG:3:0:48"), { type: "PROG", channel: 3, bank: 0, program: 48 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:VOL:1:80"), { type: "VOL", channel: 1, pct: 80 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:MASTER:95"), { type: "MASTER", pct: 95 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:CLICK:1"), { type: "CLICK", accent: true });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:PANIC"), { type: "PANIC" });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:alloff"), { type: "PANIC" });
  assert.equal(parseAudioWire("hello world"), null);
});

test("MujicaPianoSynth.handleLog routes wire events", () => {
  const synth = new MujicaPianoSynth();
  const seen = [];
  synth.noteOn = (p, v, ch) => seen.push(["ON", ch, p, v]);
  synth.noteOff = (p, ch) => seen.push(["OFF", ch, p]);
  synth.controlChange = (ch, cc, val) => seen.push(["CC", ch, cc, val]);
  synth.setProgram = (ch, b, p) => seen.push(["PROG", ch, b, p]);
  synth.panic = () => seen.push(["PANIC"]);

  assert.equal(synth.handleLog("__MUJICA_AUDIO__:ON:64:110"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:SUSTAIN:1"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:PROG:1:0:48"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:OFF:64"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:PANIC"), true);
  assert.equal(synth.handleLog("regular log"), false);

  assert.deepEqual(seen, [
    ["ON", 0, 64, 110],
    ["CC", 0, 64, 127],
    ["PROG", 1, 0, 48],
    ["OFF", 0, 64],
    ["PANIC"],
  ]);
});

test("MujicaPianoSynth.ensure resumes suspended & iOS interrupted AudioContext and CC 121 resets state", () => {
  let resumeCalls = 0;
  let silentStarts = 0;
  class FakeAudioContext {
    constructor() {
      this.state = "suspended";
      this.sampleRate = 48000;
      this.destination = {};
    }
    resume() {
      resumeCalls++;
      this.state = "running";
      return Promise.resolve();
    }
    createGain() {
      return { gain: { value: 1 }, connect() {} };
    }
    createBuffer() { return {}; }
    createBufferSource() {
      return { buffer: null, connect() {}, start() { silentStarts++; } };
    }
  }
  const origAC = globalThis.AudioContext;
  globalThis.AudioContext = FakeAudioContext;
  try {
    const synth = new MujicaPianoSynth();
    synth._bootAudioEngine = () => {};
    const ctx = synth.ensure();
    assert.equal(resumeCalls, 1, "resumes newly created suspended AudioContext immediately");
    assert.equal(silentStarts, 1, "kicks iOS audio session with 1-sample silent buffer");
    // Simulate iOS Safari non-standard "interrupted" state when switching pages/demos
    ctx.state = "interrupted";
    synth.ensure();
    assert.equal(resumeCalls, 2, "resumes iOS Safari interrupted AudioContext");

    // CC 7 / CC 11 / CC 64 followed by CC 121 Reset All Controllers
    synth.controlChange(0, 7, 0);
    synth.controlChange(0, 11, 0);
    synth.controlChange(0, 64, 127);
    assert.equal(synth.channels[0].ccVol, 0);
    assert.equal(synth.channels[0].expression, 0);
    assert.equal(synth.channels[0].sustain, true);
    synth.controlChange(0, 121, 0);
    assert.equal(synth.channels[0].ccVol, 127);
    assert.equal(synth.channels[0].expression, 127);
    assert.equal(synth.channels[0].sustain, false);
  } finally {
    if (origAC === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = origAC;
  }
});
