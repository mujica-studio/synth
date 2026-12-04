# mujica-studio/synth (`mujica_synth`)

Cross-platform piano audio command protocol, dual-thread `ui::Worker` handlers, and standalone polyphonic **Web Audio** concert grand synthesizer for **Mujica Studio**.

## Contents

- **Pion Package (`src/`)**:
  - `Cmd` / `Ev` protocol (`NoteOn`, `NoteOff`, `Sustain`, `AllNotesOff`, `ExportDemoMidi`)
  - Wire encoder (`format_audio_wire`) emitting `__MUJICA_AUDIO__:{ON|OFF|SUSTAIN|PANIC}`
  - `handle_cmd_pure` (deterministic tests / headless shots), `handle_cmd_web` (WASM → Web Audio bridge), `handle_cmd_native` (background OS thread hook for native audio backends)
- **Web Audio Module (`web/mujica_synth.mjs`)**:
  - Zero-dependency ES module implementing `MujicaPianoSynth` (3-partial harmonic piano voice, soundboard lowpass envelope, velocity-mapped dynamics, stereo bass-to-treble panning, algorithmic 1.55s concert-hall convolution reverb, CC 64 damper pedal, and wire log interceptor).

## Usage (`pion.toml`)

```toml
[dependencies]
mujica_synth = { git = "https://github.com/mujica-studio/synth.git", tag = "v0.1.0" }
```

## Test

```bash
pionc2 test .
node --test web/mujica_synth.test.mjs
```
