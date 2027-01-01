import test from "node:test";
import assert from "node:assert/strict";
import {
  midiToHz,
  parseAudioWire,
  parseMpk1,
  packMujp,
  decodeMpk1ToMujp,
  MujicaPianoSynth,
} from "./mujica_synth.mjs";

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
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:PIANO:1:86"), { type: "PIANO", id: 1, val: 86 });
  assert.deepEqual(parseAudioWire("__MUJICA_AUDIO__:PIANO:0:1"), { type: "PIANO", id: 0, val: 1 });
  assert.equal(parseAudioWire("__MUJICA_AUDIO__:PIANO:bad:86"), null);
  assert.equal(parseAudioWire("__MUJICA_AUDIO__:PIANO:1"), null);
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
  synth.setPianoParam = (id, val) => seen.push(["PIANO", id, val]);
  synth.panic = () => seen.push(["PANIC"]);

  assert.equal(synth.handleLog("__MUJICA_AUDIO__:ON:64:110"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:SUSTAIN:1"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:PROG:1:0:48"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:PIANO:0:1"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:PIANO:1:86"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:OFF:64"), true);
  assert.equal(synth.handleLog("__MUJICA_AUDIO__:PANIC"), true);
  assert.equal(synth.handleLog("regular log"), false);

  assert.deepEqual(seen, [
    ["ON", 0, 64, 110],
    ["CC", 0, 64, 127],
    ["PROG", 1, 0, 48],
    ["PIANO", 0, 1],
    ["PIANO", 1, 86],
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

function buildSyntheticMpk1(zones) {
  const metaBytes = new TextEncoder().encode(JSON.stringify({ name: "Test Grand", license: "CC-BY-3.0" }));
  let payloadTotal = 0;
  for (const z of zones) payloadTotal += z.payload.length;
  const totalSize = 20 + metaBytes.length + zones.length * 16 + payloadTotal;
  const out = new Uint8Array(totalSize);
  const dv = new DataView(out.buffer);
  out.set([77, 80, 75, 49], 0); // "MPK1"
  dv.setUint16(4, 1, true);
  dv.setUint16(6, zones.length, true);
  dv.setUint32(8, 32000, true);
  dv.setUint32(12, 3, true);
  dv.setUint32(16, metaBytes.length, true);
  out.set(metaBytes, 20);

  const dirOff = 20 + metaBytes.length;
  const payloadBase = dirOff + zones.length * 16;
  let relOff = 0;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    const o = dirOff + i * 16;
    out[o] = z.rootPitch;
    out[o + 1] = z.keyLo;
    out[o + 2] = z.keyHi;
    out[o + 3] = z.velLo;
    out[o + 4] = z.velHi;
    out[o + 5] = 2;
    dv.setInt16(o + 6, z.gainCb || 0, true);
    dv.setUint32(o + 8, relOff, true);
    dv.setUint32(o + 12, z.payload.length, true);
    out.set(z.payload, payloadBase + relOff);
    relOff += z.payload.length;
  }
  return out;
}

test("parseMpk1, packMujp, and decodeMpk1ToMujp build valid stereo MUJP binary", async () => {
  const mpk = buildSyntheticMpk1([
    { rootPitch: 60, keyLo: 21, keyHi: 89, velLo: 1, velHi: 63, gainCb: -10, payload: new Uint8Array([1, 2, 3, 4]) },
    { rootPitch: 93, keyLo: 90, keyHi: 108, velLo: 64, velHi: 127, gainCb: 5, payload: new Uint8Array([5, 6, 7, 8, 9]) },
  ]);

  const parsed = parseMpk1(mpk);
  assert.equal(parsed.zoneCount, 2);
  assert.equal(parsed.sampleRate, 32000);
  assert.equal(parsed.meta.name, "Test Grand");
  assert.equal(parsed.zones[0].gainCb, -10);
  assert.equal(parsed.zones[1].audioBytes.length, 5);

  const progress = [];
  const res = await decodeMpk1ToMujp(
    mpk,
    async (buf) => {
      const len = new Uint8Array(buf).length;
      const frames = len * 8;
      const left = new Float32Array(frames).fill(0.5);
      const right = new Float32Array(frames).fill(-0.25);
      return {
        sampleRate: 32000,
        numberOfChannels: 2,
        getChannelData: (c) => (c === 0 ? left : right),
      };
    },
    { onProgress: (p) => progress.push(p.decoded) },
  );

  assert.equal(res.zones, 2);
  assert.equal(progress.length, 2);
  const dv = new DataView(res.mujpBytes.buffer, res.mujpBytes.byteOffset, res.mujpBytes.byteLength);
  assert.equal(String.fromCharCode(...res.mujpBytes.subarray(0, 4)), "MUJP");
  assert.equal(dv.getUint16(4, true), 1);
  assert.equal(dv.getUint16(6, true), 2);
  assert.equal(dv.getUint32(8, true), 32000);
  assert.equal(dv.getUint32(12, true), 2);
  // Zone 1 rootPitch=93 should automatically set bit 0 (undamped high register)
  assert.equal(res.mujpBytes[16 + 20 + 5] & 1, 1);

  assert.throws(() => parseMpk1(new Uint8Array(40)), /bad magic/);
});

test("MujicaPianoSynth.loadPianoPack decodes, queues, and clears cleanly", async () => {
  const synth = new MujicaPianoSynth();
  const mpk = buildSyntheticMpk1([
    { rootPitch: 60, keyLo: 21, keyHi: 108, velLo: 1, velHi: 127, payload: new Uint8Array([1, 2, 3, 4]) },
  ]);
  const info = await synth.loadPianoPack(mpk, "Test Grand", {
    decodeAudioData: async () => ({
      sampleRate: 32000,
      numberOfChannels: 2,
      getChannelData: () => new Float32Array(64).fill(0.25),
    }),
  });
  assert.equal(info.zones, 1);
  assert.equal(info.name, "Test Grand");
  assert.equal(synth.pianoPack.zones, 1);

  synth.clearPianoPack();
  assert.equal(synth.pianoPack, null);
});

test("clearPianoPack during in-flight loadPianoPack cancels resurrection and temp decode context is reused", async () => {
  const origOffline = globalThis.OfflineAudioContext;
  let offlineCount = 0;
  let releaseDecode;
  globalThis.OfflineAudioContext = class FakeOfflineAC {
    constructor() {
      offlineCount += 1;
    }
    decodeAudioData() {
      return new Promise((resolve) => {
        releaseDecode = () =>
          resolve({
            sampleRate: 32000,
            numberOfChannels: 2,
            getChannelData: () => new Float32Array(32).fill(0.1),
          });
      });
    }
  };
  try {
    const synth = new MujicaPianoSynth();
    const mpk = buildSyntheticMpk1([
      { rootPitch: 60, keyLo: 21, keyHi: 72, velLo: 1, velHi: 127, payload: new Uint8Array([1, 2, 3, 4]) },
      { rootPitch: 84, keyLo: 73, keyHi: 108, velLo: 1, velHi: 127, payload: new Uint8Array([5, 6, 7, 8]) },
    ]);
    // 1. Reuse single OfflineAudioContext across multiple zones when this.ctx is null
    const synthReuse = new MujicaPianoSynth();
    globalThis.OfflineAudioContext = class CountingOfflineAC {
      constructor() { offlineCount += 1; }
      async decodeAudioData() {
        return { sampleRate: 32000, numberOfChannels: 2, getChannelData: () => new Float32Array(32).fill(0.2) };
      }
    };
    const resReuse = await synthReuse.loadPianoPack(mpk, "Reuse Grand");
    assert.equal(resReuse.zones, 2);
    assert.equal(offlineCount, 1);

    // 2. clearPianoPack() while decoding must prevent resurrection
    const singleMpk = buildSyntheticMpk1([
      { rootPitch: 60, keyLo: 21, keyHi: 108, velLo: 1, velHi: 127, payload: new Uint8Array([1, 2, 3, 4]) },
    ]);
    const p = synth.loadPianoPack(singleMpk, "Cancelled Grand", {
      decodeAudioData: () =>
        new Promise((resolve) => {
          releaseDecode = () =>
            resolve({
              sampleRate: 32000,
              numberOfChannels: 2,
              getChannelData: () => new Float32Array(32).fill(0.1),
            });
        }),
    });
    synth.clearPianoPack();
    releaseDecode();
    const cancelledRes = await p;
    assert.equal(cancelledRes.cancelled, true);
    assert.equal(synth.pianoPack, null);
    assert.equal(synth._pianoRaw, null);
  } finally {
    if (origOffline === undefined) delete globalThis.OfflineAudioContext;
    else globalThis.OfflineAudioContext = origOffline;
  }
});

test("failing earlier loadPianoPackFromUrl does not clobber newer load or duplicate fetch", async () => {
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  const fetchCalls = [];
  let rejectUrl1;
  const mpk2 = buildSyntheticMpk1([
    { rootPitch: 60, keyLo: 21, keyHi: 108, velLo: 1, velHi: 127, payload: new Uint8Array([1, 2, 3, 4]) },
  ]);
  globalThis.caches = {
    async open() {
      return {
        async match() { return undefined; },
        async put() {},
      };
    },
  };
  globalThis.fetch = (url) => {
    fetchCalls.push(url);
    if (url === "/url1.mpk") {
      return new Promise((_, reject) => { rejectUrl1 = reject; });
    }
    if (url === "/url-500.mpk") {
      return Promise.resolve({ ok: false, status: 500 });
    }
    return Promise.resolve({
      ok: true,
      clone() { return this; },
      async arrayBuffer() { return mpk2.buffer; },
    });
  };
  try {
    const synth = new MujicaPianoSynth();
    const p1 = synth.loadPianoPackFromUrl("/url1.mpk", { name: "Old Pack" });
    const p2 = synth.loadPianoPackFromUrl("/url2.mpk", {
      name: "New Pack",
      decodeAudioData: async () => ({
        sampleRate: 32000,
        numberOfChannels: 2,
        getChannelData: () => new Float32Array(32).fill(0.25),
      }),
    });
    const r2 = await p2;
    assert.equal(r2.zones, 1);
    assert.equal(synth.pianoPack.name, "Test Grand");

    // Reject url1 after url2 finished; url2 state must remain intact
    rejectUrl1(new Error("network failed"));
    await assert.rejects(p1, /network failed/);
    assert.equal(synth.pianoPack.name, "Test Grand");
    assert.equal(synth.pianoPack.state, "ready");

    // HTTP 500 with Cache API enabled should issue only a single fetch
    const synth500 = new MujicaPianoSynth();
    await assert.rejects(synth500.loadPianoPackFromUrl("/url-500.mpk"), /HTTP 500/);
    assert.equal(fetchCalls.filter((u) => u === "/url-500.mpk").length, 1);
  } finally {
    if (origFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = origFetch;
    if (origCaches === undefined) delete globalThis.caches;
    else globalThis.caches = origCaches;
  }
});
