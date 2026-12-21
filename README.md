# Supergif in a browser tab

Convert MP4, MOV, and WebM videos to GIF89a files **26–32% smaller** than gifski and FFmpeg — running 100% locally in your browser via Rust WebAssembly. Zero uploads, no watermarks.

**Live demo:** [https://gucasbot.github.io/supergif/](https://gucasbot.github.io/supergif/)

![Supergif browser video to GIF studio](./screenshot.png)

## Features

- **100% local Rust WebAssembly:** Compiles [jordanful/supergif](https://github.com/jordanful/supergif) (zero-dependency Rust) to a 108 KB `supergif.wasm` binary running inside a Web Worker. Your videos never leave your device.
- **Built-in sample clips:** Load and encode in one click without hunting for a file.
- **Interactive timeline trim bar:** Drag start/end handles or slide the selection window anywhere along a longer clip (capped to 15 seconds to keep browser memory safe).
- **Real Supergif controls & presets:** Quick presets (`Social / X`, `Discord / Slack`, `Crisp`, `Tiny`) plus direct controls for Width, exact GIF centisecond Frame Rate (`5 / 10 / 20 / 25 / 50 fps`), and Supergif's `--rate` compression parameter (`0..12`).
- **Source / GIF / Side-by-Side preview:** Compare the original video and encoded GIF89a side by side, inspect real measured stats (output size, dimensions, frame count, decode + encode time), and download immediately.

## Architecture

- `wasm-src/`: Single-threaded `wasm32-unknown-unknown` build of [jordanful/supergif](https://github.com/jordanful/supergif) exposing `alloc`, `dealloc`, `encode_gif`, `result_ptr`, `free_result`, and an imported `on_progress(done, total, phase)` callback for live frame-by-frame progress.
- `worker.js`: Instantiates `supergif.wasm` off the main thread and transfers RGB24 input / GIF89a output buffers zero-copy.
- `app.js`: Native browser `<video>` + `<canvas>` RGB24 frame extractor, interactive trim bar, presets, and comparison stage.
- `verify.mjs`: Zero-dependency headless Chrome CDP verification harness (`node verify.mjs` locally or `node verify.mjs --url https://gucasbot.github.io/supergif/` against live Pages).

## Rebuilding the WASM binary

```sh
cd wasm-src
cargo build --target wasm32-unknown-unknown --release
wasm-opt -O3 target/wasm32-unknown-unknown/release/supergif_wasm.wasm -o ../supergif.wasm
```

## Credits

Core GIF89a rate-distortion encoder by Jordan ([jordanful/supergif](https://github.com/jordanful/supergif)). See the original [interactive rate–distortion benchmark report](https://jordanful.github.io/supergif/) and [BENCHMARKS.md](https://github.com/jordanful/supergif/blob/main/BENCHMARKS.md) for the published 11-clip BD-rate comparisons (−25.8% vs. gifski, −30.7% vs. FFmpeg, −32.2% vs. FFmpeg + gifsicle `--lossy=80`).
