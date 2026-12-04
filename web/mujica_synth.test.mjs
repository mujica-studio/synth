import test from "node:test";
import assert from "node:assert/strict";
import { midiToHz, parseAudioWire, MujicaPianoSynth } from "./mujica_synth.mjs";

test("midiToHz maps A4=440Hz and middle C=261.63Hz", () => {
  assert.equal(Math.round(midiToHz(69) * 100) / 100, 440);
  assert.equal(Math.round(midiToHz(60) * 100) / 100, 261.63);
});

test("parseAudioWire decodes ON/OFF/SUSTAIN/PANIC and ignores unrelated logs", () => {
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:ON:60:100"), { type: "ON", pitch: 60, velocity: 100 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:off:60"), { type: "OFF", pitch: 60 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:SUSTAIN:1"), { type: "SUSTAIN", down: true });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:SUSTAIN:0"), { type: "SUSTAIN", down: false });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:PANIC"), { type: "PANIC" });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:alloff"), { type: "PANIC" });
  assert.equal(parseAudioWire("hello world"), null);
});

test("MujicaPianoSynth.handleLog routes wire events", () => {
  const synth = new MujicaPianoSynth();
  const seen = [];
  synth.noteOn = (p, v) => seen.push(["ON", p, v]);
  synth.noteOff = (p) => seen.push(["OFF", p]);
  synth.setSustain = (d) => seen.push(["SUSTAIN", d]);
  synth.panic = () => seen.push(["PANIC"]);

  assert.equal(synth.handleLog("__MUJICA_AUDIO__:ON:64:110"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:SUSTAIN:1"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:OFF:64"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:PANIC"), true);
  assert.equal(synth.handleLog("regular log"), false);

  assert.deepEqual(seen, [
    ["ON", 64, 110],
    ["SUSTAIN", true],
    ["OFF", 64],
    ["PANIC"],
  ]);
});
