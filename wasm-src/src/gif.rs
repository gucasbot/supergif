// Single-threaded WASM build of supergif::gif

// GIF89a image data. Keys are (prefix code, next symbol), packed in 20 bits.
struct Bits {
    data: Vec<u8>,
    pending: u32,
    used: u8,
}
impl Bits {
    fn put(&mut self, code: u16, width: u8) {
        debug_assert!(code < 1 << width);
        self.pending |= (code as u32) << self.used;
        self.used += width;
        while self.used >= 8 {
            self.data.push(self.pending as u8);
            self.pending >>= 8;
            self.used -= 8;
        }
    }
}

impl Bits {
    fn start() -> Self {
        let mut bits = Self {
            data: Vec::new(),
            pending: 0,
            used: 0,
        };
        bits.put(256, 9);
        bits
    }
    fn finish(mut self) -> Vec<u8> {
        if self.used != 0 {
            self.data.push(self.pending as u8);
        }
        self.data
    }
}

struct Dictionary {
    table: [u32; 8192],
    transparent: [u16; 4096],
    pairs: Vec<u16>,
    epoch: u16,
    next: u16,
    prefix: u16,
}
impl Dictionary {
    fn new(x: u8) -> Self {
        Self {
            table: [0; 8192],
            transparent: [0; 4096],
            pairs: vec![0; 65536],
            epoch: 4096,
            next: 258,
            prefix: x as u16,
        }
    }
    fn reset(&mut self, x: u8) {
        self.epoch = self.epoch.wrapping_add(4096);
        if self.epoch == 0 {
            self.pairs.fill(0);
            self.transparent.fill(0);
            self.epoch = 4096;
        }
        self.table.fill(0);

        self.next = 258;
        self.prefix = x as u16;
    }
    fn width(&self) -> u8 {
        (16 - (self.next - 1).leading_zeros()) as u8
    }
    fn after_emit(&self) -> u8 {
        (16 - self.next.leading_zeros()).min(12) as u8
    }
    // A fresh table has emitted next-258 phrases. Charge the pending
    // phrase, the increments after 9, 10 and 11 bits, then CLEAR or EOI.
    fn segment_bits(&self) -> usize {
        let n = self.next as usize;
        (n - 257) * 9
            + n.saturating_sub(512)
            + n.saturating_sub(1024)
            + n.saturating_sub(2048)
            + self.after_emit() as usize
    }
    // Return false when adding this symbol requires emitting the old prefix.
    #[inline]
    fn extend(&mut self, x: u8, limit: u16) -> bool {
        let key = (self.prefix as u32) << 8 | x as u32;
        // A literal pair uses 16 key bits. The high four bits of a slot
        // mark its generation. Clear the whole array only on wraparound.
        if self.prefix < 256 {
            let entry = self.pairs[key as usize];
            if (entry & !4095) == self.epoch {
                self.prefix = entry & 4095;
                return true;
            }
            if self.next < limit {
                self.pairs[key as usize] = self.epoch | self.next;
            }
        } else if x == 255 {
            let link = &mut self.transparent[self.prefix as usize];
            if *link & !4095 == self.epoch {
                self.prefix = *link & 4095;
                return true;
            }
            if self.next < limit {
                *link = self.epoch | self.next;
            }
        } else {
            let mut i = (key.wrapping_mul(2654435761) >> 19) as usize;
            while self.table[i] != 0 && self.table[i] >> 12 != key {
                i = (i + 1) & 8191;
            }
            if self.table[i] != 0 {
                self.prefix = (self.table[i] & 4095) as u16;
                return true;
            }
            if self.next < limit {
                self.table[i] = (key << 12) | self.next as u32;
            }
        }

        if self.next < limit {
            self.next += 1;
        }
        self.prefix = x as u16;
        false
    }
}

fn write_segment(
    bits: &mut Bits,
    dict: &mut Dictionary,
    pixels: &[u8],
    limit: u16,
    terminator: u16,
    defer: bool,
) {
    dict.reset(pixels[0]);
    for &x in &pixels[1..] {
        let (prefix, width, full) = (dict.prefix, dict.width(), dict.next == limit);
        if !dict.extend(x, limit) {
            bits.put(prefix, width);
            if full && !defer {
                bits.put(256, dict.after_emit());
                dict.reset(x);
            }
        }
    }
    bits.put(dict.prefix, dict.width());
    bits.put(terminator, dict.after_emit());
}

#[cfg(test)]
#[allow(dead_code)]
fn lzw(pixels: &[u8], limit: u16) -> Vec<u8> {
    let mut bits = Bits::start();
    write_segment(
        &mut bits,
        &mut Dictionary::new(0),
        pixels,
        limit,
        257,
        false,
    );
    bits.finish()
}

// Each edge starts with an empty dictionary. Include the cost of flushing
// the pending phrase and CLEAR (or EOI) at the destination, without padding.
// Mask variants must all produce the same displayed colors. A reset is a
// legal splice point: neither the dictionary nor the bit width crosses it.
#[cfg(test)]
#[allow(dead_code)]
fn adaptive(variants: &[&[u8]], bound: usize) -> Option<Vec<u8>> {
    adaptive_with(&mut Dictionary::new(0), variants, bound)
}
fn adaptive_with(dict: &mut Dictionary, variants: &[&[u8]], bound: usize) -> Option<Vec<u8>> {
    let len = variants[0].len();
    const STEP: usize = 256;
    let n = len.div_ceil(STEP);
    let mut cost = vec![usize::MAX; n + 1];
    let mut from = vec![(0, 0); n + 1];
    cost[0] = 9;
    const MAX_STEPS: usize = 48;
    // Each row holds the minimum cost to the next 48 possible boundaries.
    // Apply each row immediately. Later rows never relax an earlier node.
    // At block boundaries also price long edges across low-entropy
    // spans. Keep the same 16-bit cost limit for frozen dictionaries.
    const LONG: usize = 15;
    let length = |k: usize| {
        if k < MAX_STEPS {
            k + 1
        } else {
            (2 + k - MAX_STEPS) * MAX_STEPS
        }
    };
    let mut reached = vec![0; variants.len()];
    for i in 0..n {
        let mut row = [(u16::MAX, 0u8); MAX_STEPS + LONG];
        let count = if i % MAX_STEPS == 0 {
            MAX_STEPS + LONG
        } else {
            MAX_STEPS
        };
        for (mask, pixels) in variants.iter().enumerate() {
            // Include the symbol that ended the earlier parse. Without it,
            // a different continuation could keep that dictionary alive.
            let start = i * STEP;
            if let Some(other) =
                (0..mask).find(|&m| variants[m][start..reached[m]] == pixels[start..reached[m]])
            {
                reached[mask] = reached[other];
                continue;
            }
            reached[mask] = len.min((i + length(count - 1)) * STEP);
            dict.reset(pixels[i * STEP]);
            let mut frozen = 0usize;
            let mut pos = i * STEP + 1;
            'edge: for (delta, edge) in row.iter_mut().take(count).enumerate() {
                if pos >= len && delta != 0 {
                    break;
                }
                let end = ((i + length(delta)) * STEP).min(len);
                for (offset, &x) in pixels[pos..end].iter().enumerate() {
                    let full = dict.next == 4096;
                    if !dict.extend(x, 4096) && full {
                        frozen += 12;
                        if frozen + dict.segment_bits() >= u16::MAX as usize {
                            reached[mask] = pos + offset + 1;
                            break 'edge;
                        }
                    }
                }
                pos = end;
                let bits = dict.segment_bits() + frozen;
                debug_assert!(bits < u16::MAX as usize);
                if bits < edge.0 as usize {
                    *edge = (bits as u16, mask as u8);
                }
            }
        }
        for (k, &(bits, mask)) in row.iter().enumerate() {
            if bits == u16::MAX {
                break;
            }
            let j = (i + length(k)).min(n);
            let total = cost[i] + bits as usize;
            if total < cost[j] {
                cost[j] = total;
                from[j] = (i, mask as usize);
            }
        }
    }
    if cost[n].div_ceil(8) >= bound {
        return None;
    }
    let mut segments = Vec::new();
    let mut end = n;
    while end > 0 {
        let (start, mask) = from[end];
        segments.push((start * STEP, (end * STEP).min(len), mask));
        end = start;
    }
    let mut bits = Bits::start();
    for (start, end, mask) in segments.into_iter().rev() {
        let pixels = variants[mask];
        write_segment(
            &mut bits,
            dict,
            &pixels[start..end],
            4096,
            if end == pixels.len() { 257 } else { 256 },
            true,
        );
    }
    let stream = bits.finish();
    debug_assert_eq!(stream.len(), cost[n].div_ceil(8));
    Some(stream)
}

// No bit buffer is needed for rejected trials. The table size
// determines the number of phrases at each width since the last reset.
fn fixed_bytes(dict: &mut Dictionary, pixels: &[u8], limit: u16, bound: usize) -> usize {
    let mut used = 9;
    dict.reset(pixels[0]);
    for &x in &pixels[1..] {
        let full = dict.next == limit;
        if !dict.extend(x, limit) && full {
            used += dict.segment_bits();
            if used.div_ceil(8) >= bound {
                return bound;
            }
            dict.reset(x);
        }
    }
    (used + dict.segment_bits()).div_ceil(8)
}

#[derive(Clone, Copy)]
struct Plan {
    bytes: usize,
    limit: u16,
    mask: usize,
}
impl Plan {
    fn price(dict: &mut Dictionary, pixels: &[u8], mask: usize, bound: usize) -> Self {
        let mut best = Self {
            bytes: bound,
            limit: 4096,
            mask,
        };
        for limit in [4096, 2047, 1023, 511] {
            let bytes = fixed_bytes(dict, pixels, limit, best.bytes);
            if bytes < best.bytes {
                best.bytes = bytes;
                best.limit = limit;
            }
        }
        best
    }
    fn materialize(self, dict: &mut Dictionary, variants: &[&[u8]]) -> Vec<u8> {
        adaptive_with(dict, variants, self.bytes).unwrap_or_else(|| {
            let mut bits = Bits::start();
            write_segment(&mut bits, dict, variants[self.mask], self.limit, 257, false);
            let data = bits.finish();
            debug_assert_eq!(data.len(), self.bytes);
            data
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Rect {
    x: usize,
    y: usize,
    width: usize,
    height: usize,
}
impl Rect {
    fn bounds(data: &[u8], w: usize) -> Option<Self> {
        let (mut l, mut r, mut t, mut b) = (w, 0, data.len() / w, 0);
        for (y, row) in data.chunks_exact(w).enumerate() {
            if let Some(x) = row.iter().position(|&v| v != 255) {
                l = l.min(x);
                t = t.min(y);
                b = y + 1;
                r = r.max(row.iter().rposition(|&v| v != 255).unwrap() + 1);
            }
        }
        (b != 0).then(|| Self {
            x: l,
            y: t,
            width: r - l,
            height: b - t,
        })
    }
    fn positions(self, w: usize) -> impl Iterator<Item = usize> {
        (self.y..self.y + self.height)
            .flat_map(move |y| y * w + self.x..y * w + self.x + self.width)
    }
    fn copy(self, data: &[u8], w: usize) -> Vec<u8> {
        let mut rect = Vec::with_capacity(self.width * self.height);
        for y in self.y..self.y + self.height {
            let start = y * w + self.x;
            rect.extend_from_slice(&data[start..start + self.width]);
        }
        rect
    }
}

struct Job {
    rect: Vec<u8>,
    opaque: Option<Vec<u8>>,
    plan: Plan,
    
}
impl Job {
    fn compress(self, dict: &mut Dictionary) -> Vec<u8> {
        let Self {
            rect,
            opaque,
            mut plan,
            } = self;
        let data = if let Some(opaque) = opaque {
            let mut hybrid = rect.clone();
            let mut pos = 0;
            while pos < rect.len() {
                if rect[pos] != 255 {
                    pos += 1;
                    continue;
                }
                let start = pos;
                while pos < rect.len() && rect[pos] == 255 {
                    pos += 1;
                }
                if pos - start <= 3 {
                    hybrid[start..pos].copy_from_slice(&opaque[start..pos]);
                }
            }
            // Within a constant-color run, repaint held pixels only if
            // the run already includes at least one mandatory update.
            let mut runs = rect.clone();
            let mut start = 0;
            while start < runs.len() {
                let mut end = start + 1;
                let x = opaque[start];
                while end < runs.len() && opaque[end] == x {
                    end += 1;
                }
                if end > start + 1 && rect[start..end].contains(&x) {
                    runs[start..end].fill(x);
                }
                start = end;
            }
            let mut variants = vec![rect.as_slice()];
            for alt in [&hybrid, &opaque, &runs] {
                if variants.contains(&alt.as_slice()) {
                    continue;
                }
                let flat = Plan::price(dict, alt, variants.len(), plan.bytes);
                if flat.bytes < plan.bytes {
                    plan = flat;
                }
                variants.push(alt.as_slice());
            }
            plan.materialize(dict, &variants)
        } else {
            plan.materialize(dict, &[&rect])
        };
        data
    }
}


// Reserve the highest index for transparency. GIF requires at least
// two bits in the image data, even for a monochrome image.
fn depth(colors: usize) -> u8 {
    (colors + 1).next_power_of_two().ilog2().max(2) as u8
}

// Decode only code boundaries in our own eight-bit stream. No phrase
// expansion or per-pixel storage is needed to rebase a smaller alphabet.
fn image_codes(data: &[u8]) -> impl Iterator<Item = u16> + '_ {
    let (mut pending, mut have, mut width, mut next) = (0u32, 0u8, 9u8, 258u16);
    let mut input = data.iter();
    let mut done = false;
    std::iter::from_fn(move || {
        if done {
            return None;
        }
        while have < width {
            pending |= (*input.next().unwrap() as u32) << have;
            have += 8;
        }
        let code = (pending & ((1 << width) - 1)) as u16;
        pending >>= width;
        have -= width;
        match code {
            257 => done = true,
            256 => {
                next = 258;
                width = 9;
            }
            _ => {
                width = (16 - next.leading_zeros()).min(12) as u8;
                next = (next + 1).min(4096);
            }
        }
        Some(code)
    })
}

// A permutation of the literal alphabet preserves every phrase and reset.
// Rebase codes after mask selection so only symbols actually emitted pay
// for palette entries. Each nonliteral shifts by the same amount as CLEAR.
// The old encoder stops adding entries at 4096. A narrower decoder may
// learn extra entries after this point, but the stream never refers to them.
fn compact(data: &[u8], local: &[u8], global: u8) -> Option<(u8, Vec<u8>, Vec<u8>)> {
    if local.is_empty() && global == 8 {
        return None;
    }
    let mut used = [false; 256];
    let mut count = 0usize;
    if !local.is_empty() {
        for code in image_codes(data) {
            if code < 255 && !used[code as usize] {
                count += 1;
                if count >= 128 {
                    return None;
                }
                used[code as usize] = true;
            }
        }
    }
    let bits = if local.is_empty() {
        global
    } else {
        depth(count)
    };
    let clear = 1u16 << bits;
    let mut map: [u16; 256] = std::array::from_fn(|i| i as u16);
    let mut table = Vec::new();
    if !local.is_empty() {
        for (i, &present) in used.iter().enumerate() {
            if present {
                map[i] = (table.len() / 3) as u16;
                table.extend_from_slice(&local[i * 3..i * 3 + 3]);
            }
        }
        table.resize(3 * clear as usize, 0);
    }
    map[255] = clear - 1;
    let mut out = Bits {
        data: Vec::with_capacity(data.len()),
        pending: 0,
        used: 0,
    };
    let mut next = clear + 2;
    let mut width = bits + 1;
    for code in image_codes(data) {
        let wire = if code < 256 {
            map[code as usize]
        } else {
            code - 256 + clear
        };
        out.put(wire, width);
        if code == 256 {
            next = clear + 2;
            width = bits + 1;
        } else {
            width = (16 - next.leading_zeros()).min(12) as u8;
            next = (next + 1).min(4096);
        }
    }
    let result = out.finish();
    debug_assert!(result.len() <= data.len());
    Some((bits, table, result))
}

pub struct Gif {
    depth: u8,
    dict: Box<Dictionary>,
    scratch: Box<Dictionary>,
    pub bytes: Vec<u8>,
    width: usize,
    local: Vec<u8>,
}
impl Gif {
    fn word(&mut self, n: usize) {
        self.bytes.extend_from_slice(&(n as u16).to_le_bytes());
    }
    pub fn new(w: usize, h: usize, pal: &[[u8; 3]], _count: usize) -> Self {
        let depth = depth(pal.len());
        let mut gif = Self {
            depth,
            dict: Box::new(Dictionary::new(0)),
            scratch: Box::new(Dictionary::new(0)),
            bytes: b"GIF89a".to_vec(),
            width: w,
            local: Vec::new(),
        };
        gif.word(w);
        gif.word(h);
        gif.bytes.extend([0xf0 | (depth - 1), 0, 0]);
        for &c in pal {
            gif.bytes.extend(c);
        }
        gif.bytes.resize(13 + (3 << depth), 0);
        gif.bytes
            .extend_from_slice(b"\x21\xff\x0bNETSCAPE2.0\x03\x01\0\0\0");
        gif
    }
    pub fn use_global(&mut self) {
        self.local.clear();
    }
    pub fn set_local(&mut self, pal: &[[u8; 3]]) {
        self.local.clear();
        for &rgb in pal {
            self.local.extend(rgb);
        }
        self.local.resize(768, 0);
    }
    fn image(&mut self, area: Rect, data: &[u8], delay: usize, local: &[u8]) {
        let remap = compact(data, local, self.depth);
        let (bits, local, data) = match &remap {
            Some((bits, table, stream)) => (*bits, table.as_slice(), stream.as_slice()),
            None => (8, local, data),
        };
        self.bytes.extend([0x21, 0xf9, 4, 5]);
        self.word(delay);
        self.bytes.extend([((1u16 << bits) - 1) as u8, 0, 0x2c]);
        for v in [area.x, area.y, area.width, area.height] {
            self.word(v);
        }
        if !local.is_empty() {
            self.bytes.push(0x80 | (bits - 1));
            self.bytes.extend_from_slice(local);
        } else {
            self.bytes.push(0);
        }
        self.bytes.push(bits);
        for block in data.chunks(255) {
            self.bytes.push(block.len() as u8);
            self.bytes.extend_from_slice(block);
        }
        self.bytes.push(0);
    }
    fn hold(&mut self, delay: usize) {
        let mut bits = Bits::start();
        bits.put(255, 9);
        bits.put(257, 9);
        self.image(
            Rect {
                x: 0,
                y: 0,
                width: 1,
                height: 1,
            },
            &bits.finish(),
            delay,
            &[],
        );
    }
    pub fn frame(&mut self, data: &[u8], model: crate::rdo::Model<'_>, delay: usize) {
        let w = self.width;
        let Some(mut area) = Rect::bounds(data, w) else {
            return self.hold(delay);
        };
        let mut rect = area.copy(data, w);
        let dict = &mut self.dict;
        let mut plan = Plan::price(dict, &rect, 0, usize::MAX);
        if model.lambda > 0. {
            let mut candidate = rect.clone();
            let distortion = model.refine(&mut candidate, area.positions(w));
            let inner = Rect::bounds(&candidate, area.width);
            let frame_cost = |n: usize| n + n.div_ceil(255);
            if inner.is_none() {
                let saving = frame_cost(plan.bytes) + self.local.len() - frame_cost(4);
                if distortion < model.lambda * 8. * saving as f32 {
                    return self.hold(delay);
                }
            } else if let Some(crop) = inner {
                if crop.width != area.width || crop.height != area.height {
                    candidate = crop.copy(&candidate, area.width);
                }
                let refined = Plan::price(dict, &candidate, 0, usize::MAX);
                if distortion
                    + model.lambda
                        * 8.
                        * (frame_cost(refined.bytes) as f32 - frame_cost(plan.bytes) as f32)
                    < 0.
                {
                    area = Rect {
                        x: area.x + crop.x,
                        y: area.y + crop.y,
                        ..crop
                    };
                    plan = refined;
                    rect = candidate;
                }
            }
        }
        for (&idx, i) in rect.iter().zip(area.positions(w)) {
            if idx != 255 {
                model.canvas[i] = idx;
            }
        }
        let opaque = rect
            .contains(&255)
            .then(|| area.positions(w).map(|i| model.canvas[i]).collect());
        let bytes = Job {
            rect,
            opaque,
            plan,
        }
        .compress(&mut self.scratch);
        let local = self.local.clone();
        self.image(area, &bytes, delay, &local);
    }
    pub fn finish(mut self) -> Vec<u8> {
        self.bytes.push(0x3b);
        self.bytes
    }
}
