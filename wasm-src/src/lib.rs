mod color;
mod gif;
mod rdo;

use color::{lab, linear_table, Palette};
use gif::Gif;
use std::alloc::{alloc as rust_alloc, dealloc as rust_dealloc, Layout};
use std::cell::RefCell;

extern "C" {
    fn on_progress(done: u32, total: u32, phase: u32);
}

fn report(done: usize, total: usize, phase: u32) {
    unsafe {
        on_progress(done as u32, total as u32, phase);
    }
}

thread_local! {
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return std::ptr::NonNull::dangling().as_ptr();
    }
    let layout = Layout::from_size_align(size, 1).unwrap();
    unsafe { rust_alloc(layout) }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, size: usize) {
    if size == 0 || ptr.is_null() {
        return;
    }
    let layout = Layout::from_size_align(size, 1).unwrap();
    unsafe { rust_dealloc(ptr, layout) }
}

#[no_mangle]
pub extern "C" fn result_ptr() -> *const u8 {
    RESULT.with(|r| r.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn free_result() {
    RESULT.with(|r| {
        let mut v = r.borrow_mut();
        v.clear();
        v.shrink_to_fit();
    });
}

#[no_mangle]
pub extern "C" fn encode_gif(
    w: usize,
    h: usize,
    fps: usize,
    ptr: *const u8,
    len: usize,
    rate: f32,
) -> usize {
    if w == 0 || h == 0 || w > 65535 || h > 65535 || fps == 0 || fps > 50 {
        return 0;
    }
    let stride = w.saturating_mul(h).saturating_mul(3);
    if stride == 0 || len == 0 || len % stride != 0 {
        return 0;
    }
    let rate = rate.clamp(0.0, 12.0);
    let src = unsafe { std::slice::from_raw_parts(ptr, len) };
    let gif = encode(w, h, fps, src, rate);
    let out_len = gif.len();
    RESULT.with(|r| {
        *r.borrow_mut() = gif;
    });
    out_len
}

fn hold_bound(penalty: f32, change: f32) -> f32 {
    penalty - (0.5 * penalty).min(0.24 * change / (1. + change))
}

fn encode(w: usize, h: usize, fps: usize, src: &[u8], rate: f32) -> Vec<u8> {
    let lut = linear_table();
    let stride = 3 * w * h;
    let total_frames = src.len() / stride;
    report(0, total_frames, 1);

    let mut cuts = vec![0];
    let mut last = [0usize; 1024];
    let mut start = last;
    for (t, frame) in src.chunks_exact(stride).enumerate() {
        let mut hist = [0usize; 1024];
        let sample = (w * h / 1024).max(1);
        for i in color::samples(w * h, sample) {
            let [l, a, b] = lab(&frame[3 * i..], &lut);
            let bin = |x: f32| ((x / 6. + 4.) as usize).min(7);
            hist[((l * 0.16) as usize).min(15) * 64 + bin(a) * 8 + bin(b)] += 1;
        }
        let variation = |ref_hist: &[usize]| {
            hist.iter()
                .zip(ref_hist)
                .map(|(a, b)| a.abs_diff(*b))
                .sum::<usize>()
        };
        let len = t - cuts.last().unwrap() / stride;
        let samples = (w * h).div_ceil(sample);
        if t == 0 {
            start = hist;
        }
        if (len >= 4 && variation(&last) > samples)
            || (len >= 12 && variation(&start) > samples / 2 && t + 8 <= total_frames)
        {
            cuts.push(t * stride);
            start = hist;
        }
        last = hist;
    }
    cuts.push(src.len());

    let reference = Palette::train(src, &lut);
    let rate = rate * (reference.noise / 1.15).clamp(0.10, 1.85);
    let competing = cuts.len() > 2 && !reference.exact;
    let grand_total = if competing { total_frames * 2 } else { total_frames };
    let mut done_frames = 0usize;

    let mut try_partition = |bounds: &[usize], phase: u32| {
        let longest = bounds.windows(2).rev().max_by_key(|p| p[1] - p[0]).unwrap();
        let local_table;
        let global = if bounds.len() == 2 {
            &reference
        } else {
            local_table = Palette::train(&src[longest[0]..longest[1]], &lut);
            &local_table
        };
        let mut gif = Gif::new(w, h, &global.rgb, 1);
        let mut error = 0.;
        for pair in bounds.windows(2) {
            let slice = &src[pair[0]..pair[1]];
            let local;
            let pal = if pair == longest {
                gif.use_global();
                global
            } else {
                local = Palette::train(slice, &lut);
                gif.set_local(&local.rgb);
                &local
            };
            error += encode_shot(
                &mut gif,
                w,
                h,
                fps,
                slice,
                rate,
                pal,
                &mut done_frames,
                grand_total,
                phase,
            );
        }
        let bytes = gif.finish();
        let cost = error + bytes.len() as f64 * 8. * (0.11 * rate) as f64;
        (bytes, cost)
    };

    if !competing {
        return try_partition(&[0, src.len()], 2).0;
    }
    let global = try_partition(&[0, src.len()], 2);
    let local = try_partition(&cuts, 3);
    if local.1 < global.1 {
        local.0
    } else {
        global.0
    }
}

#[allow(clippy::too_many_arguments)]
fn encode_shot(
    out: &mut Gif,
    w: usize,
    h: usize,
    fps: usize,
    src: &[u8],
    rate: f32,
    pal: &Palette,
    done_frames: &mut usize,
    grand_total: usize,
    phase: u32,
) -> f64 {
    let lut = linear_table();
    let mut error = 0.;
    let rate = if pal.exact { 0. } else { rate };
    let mut nearest = vec![u32::MAX; 65536];
    let mut canvas = vec![255; w * h];
    let mut targets = vec![rdo::Target::default(); w * h];
    let mut indices = vec![0; w * h];
    let mut prev = vec![[0.; 3]; w * h];
    let mut err = vec![[0.; 3]; w * h + w + 2];
    let delay = (100 / fps).max(2);
    let mut frames = src
        .chunks_exact(3 * w * h)
        .map(|frame| {
            let pixels: Vec<_> = frame
                .chunks_exact(3)
                .map(|rgb| lab(rgb, &lut))
                .collect();
            (frame, pixels)
        })
        .peekable();
    while let Some((frame, mut pixels)) = frames.next() {
        let future = frames.peek().map(|(_, p)| p.as_slice());
        err.fill([0.; 3]);
        if canvas[0] != 255 && prev == pixels {
            indices.fill(255);
        } else {
            for y in 0..h {
                let reverse = y % 2 == 1;
                for k in 0..w {
                    let col = if reverse { w - 1 - k } else { k };
                    let i = y * w + col;
                    let p = pixels[i];
                    let activity = 0.5
                        * (color::distance(p, pixels[if col == 0 { i } else { i - 1 }])
                            + color::distance(p, pixels[if col + 1 == w { i } else { i + 1 }])
                            + color::distance(p, pixels[if y == 0 { i } else { i - w }])
                            + color::distance(p, pixels[if y + 1 == h { i } else { i + w }]));
                    let strength = 0.98 * (1. - activity / 3.).max(0.);
                    let x = std::array::from_fn(|j| p[j] + strength * err[i][j]);

                    let old = canvas[i];
                    let change = color::distance(p, prev[i]);
                    let mut penalty = rate * (0.75 + 2.0 / (1. + change * 4.));
                    if let Some(next) = future {
                        if old != 255 {
                            let shown = pal.cols[old as usize];
                            let stay = color::distance(shown, next[i]);
                            let follow = color::distance(p, next[i]);
                            let scale = rate + 0.01;
                            penalty *=
                                1. + 0.70 * (scale / (scale + stay) - scale / (scale + follow));
                        }
                    }
                    let old_err = if old == 255 {
                        f32::INFINITY
                    } else {
                        color::distance(x, pal.cols[old as usize])
                    };
                    let index = if old != 255
                        && (prev[i] == p || old_err <= hold_bound(penalty, change))
                    {
                        old
                    } else {
                        let (idx, d) = if x == p {
                            let r = frame[3 * i];
                            let g = frame[3 * i + 1];
                            let b = frame[3 * i + 2];
                            let key = u32::from_le_bytes([r, g, b, 0]);
                            let cell = &mut nearest[(key.wrapping_mul(2654435761) >> 16) as usize];
                            if *cell >> 8 == key && *cell as u8 != 255 {
                                let idx = *cell as u8;
                                (idx, color::distance(p, pal.cols[idx as usize]))
                            } else {
                                let pair = pal.tree.nearest_bounded(x, old_err);
                                *cell = (key << 8) | pair.0 as u32;
                                pair
                            }
                        } else {
                            pal.tree.nearest_bounded(x, old_err)
                        };
                        if old != 255 {
                            let prior = pal.cols[old as usize];
                            let ideal = std::array::from_fn(|k| prior[k] + p[k] - prev[i][k]);
                            let extra = color::distance(ideal, pal.cols[idx as usize]) - change;
                            penalty +=
                                (0.24 * extra / (1. + change)).clamp(-0.5 * penalty, penalty);
                        }
                        if old != 255
                            && (old_err <= d + penalty
                                || (change < 0.3
                                    && color::distance(p, pal.cols[old as usize])
                                        <= color::distance(p, pal.cols[idx as usize]) + penalty))
                        {
                            old
                        } else {
                            idx
                        }
                    };
                    indices[i] = if index == old { 255 } else { index };
                    targets[i] = rdo::Target {
                        x,
                        penalty,
                        smooth: strength,
                    };
                    if strength > 0. {
                        for j in 0..3 {
                            let e = (x[j] - pal.cols[index as usize][j]).clamp(-3., 3.) / 16.;
                            if k + 1 < w {
                                let forward = if reverse { i - 1 } else { i + 1 };
                                err[forward][j] += 7. * e;
                                err[forward + w][j] += e;
                            }
                            if k > 0 {
                                let back = if reverse { i + 1 } else { i - 1 };
                                err[back + w][j] += 3. * e;
                            }
                            err[i + w][j] += 5. * e;
                        }
                    }
                }
            }
        }
        std::mem::swap(&mut pixels, &mut prev);
        out.frame(
            &indices,
            rdo::Model {
                colors: &pal.cols,
                targets: &targets,
                canvas: &mut canvas,
                lambda: 0.11 * rate,
            },
            delay,
        );
        for (&idx, &p) in canvas.iter().zip(&prev) {
            error += color::distance(pal.cols[idx as usize], p) as f64;
        }
        *done_frames += 1;
        report(*done_frames, grand_total, phase);
    }
    error
}
