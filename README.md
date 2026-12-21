# supergif

Convert MP4, MOV, and WebM videos to compact GIF89a files directly in your browser using [jordanful/supergif](https://github.com/jordanful/supergif) compiled to a 108 KB Rust WebAssembly binary. Zero uploads, no watermarks, runs 100% locally in a Web Worker.

**Live demo:** https://gucasbot.github.io/supergif/

![supergif browser interface](./screenshot.png)

## Features

- **100% local Rust WebAssembly encoder:** Runs `jordanful/supergif` off the main thread in a Web Worker. Videos never leave your device.
- **Drag-and-drop, clipboard paste, or built-in samples:** Drop any MP4, MOV, or WebM clip anywhere on the page, paste from your clipboard, or try `sunset.mp4` / `kinetic.mp4`.
- **Interactive trim bar:** Drag start/end handles, slide the 15-second selection window on longer clips, or nudge with `ArrowLeft` / `ArrowRight`.
- **Native inline controls & presets:** Width, exact GIF centisecond FPS (`5 / 10 / 20 / 25 / 50`), real `--rate` compression slider, and presets (`Balanced`, `Social / X`, `Crisp`, `Tiny`).
- **Encoded GIF / Original / Side-by-side preview:** Compare output against the original clip with real measured file size, dimensions, frame count, and encode time.

## Controls

| Control | Action |
|---|---|
| Drop / click / paste | Load any MP4, MOV, or WebM clip |
| Width / FPS / Rate / Preset | Configure output dimensions, exact centisecond FPS, and `--rate` |
| Trim handles & window | Drag to trim (15s max window); focus handle + `ArrowLeft`/`ArrowRight` to nudge by 0.1s |
| `Space` | Play/pause original video preview |
| Encoded GIF / Original / Side-by-side | Switch preview mode |
| Re-encode / Download GIF | Re-run WASM encode with updated settings or save the GIF89a file |

## Architecture

- `wasm-src/`: Single-threaded `wasm32-unknown-unknown` build of [jordanful/supergif](https://github.com/jordanful/supergif) exposing `alloc`, `dealloc`, `encode_gif`, `result_ptr`, `free_result`, and `on_progress(done, total, phase)`.
- `worker.js`: Instantiates `supergif.wasm` off the main thread and transfers RGB24 input / GIF89a output buffers zero-copy.
- `app.js`: Native browser `<video>` + `<canvas>` RGB24 frame extractor, interactive trim bar, presets, and comparison view.
- `verify.mjs`: Zero-dependency headless Chrome CDP verification harness (`node verify.mjs` locally or `node verify.mjs --url https://gucasbot.github.io/supergif/` against live Pages).

## Rebuilding the WASM binary

```sh
cd wasm-src
cargo build --target wasm32-unknown-unknown --release
wasm-opt -O3 target/wasm32-unknown-unknown/release/supergif_wasm.wasm -o ../supergif.wasm
```

## Credits

Core GIF89a rate-distortion encoder by Jordan ([jordanful/supergif](https://github.com/jordanful/supergif)). Published 11-clip BD-rate benchmarks at matched DSSIM quality: 25.8% smaller than gifski, 30.7% smaller than FFmpeg, and 32.2% smaller than FFmpeg + gifsicle (`--lossy=80`) ([BENCHMARKS.md](https://github.com/jordanful/supergif/blob/main/BENCHMARKS.md)).
