// Björn Ottosson's Oklab transforms, scaled so a unit is 0.01 in Oklab.
pub type Lab = [f32; 3];
pub type Rgb = [u8; 3];

pub fn linear_table() -> [f32; 256] {
    std::array::from_fn(|i| {
        let x = i as f32 / 255.;
        if x <= 0.04045 {
            x / 12.92
        } else {
            ((x + 0.055) / 1.055).powf(2.4)
        }
    })
}
#[inline]
pub fn lab(rgb: &[u8], lut: &[f32; 256]) -> Lab {
    let [r, g, b] = [rgb[0], rgb[1], rgb[2]].map(|c| lut[c as usize]);
    let l = (0.41222147 * r + 0.53633255 * g + 0.05144599 * b).cbrt();
    let m = (0.2119035 * r + 0.6806995 * g + 0.10739696 * b).cbrt();
    let s = (0.08830246 * r + 0.28171885 * g + 0.6299787 * b).cbrt();
    [
        100. * (0.21045426 * l + 0.7936178 * m - 0.004072047 * s),
        100. * (1.9779985 * l - 2.4285922 * m + 0.4505937 * s),
        100. * (0.025904037 * l + 0.78277177 * m - 0.80867577 * s),
    ]
}
fn srgb([v, a, b]: Lab) -> Rgb {
    let l = ((v + 0.39633778 * a + 0.21580376 * b) * 0.01).powi(3);
    let m = ((v - 0.105561346 * a - 0.06385417 * b) * 0.01).powi(3);
    let s = ((v - 0.08948418 * a - 1.2914855 * b) * 0.01).powi(3);
    [
        4.0767417 * l - 3.3077116 * m + 0.23096994 * s,
        -1.268438 * l + 2.6097574 * m - 0.3413194 * s,
        -0.0041960863 * l - 0.7034186 * m + 1.7076147 * s,
    ]
    .map(|x| {
        let y = if x <= 0.0031308 {
            x * 12.92
        } else {
            1.055 * x.powf(1. / 2.4) - 0.055
        };
        (y * 255.).round() as u8
    })
}
#[inline]
pub fn distance(a: Lab, b: Lab) -> f32 {
    (a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)
}

struct Node {
    axis: u8,
    index: u8,
    color: Lab,
}
pub struct Tree(Vec<Node>);
impl Tree {
    fn split(nodes: &mut [Node]) {
        if nodes.is_empty() {
            return;
        }
        let mut lo = [f32::MAX; 3];
        let mut hi = [f32::MIN; 3];
        for p in nodes.iter() {
            for i in 0..3 {
                lo[i] = lo[i].min(p.color[i]);
                hi[i] = hi[i].max(p.color[i]);
            }
        }
        let axis = (0..3)
            .max_by(|&i, &j| (hi[i] - lo[i]).total_cmp(&(hi[j] - lo[j])))
            .unwrap();
        let (l, m, r) = nodes.select_nth_unstable_by(nodes.len() / 2, |a, b| {
            a.color[axis].total_cmp(&b.color[axis])
        });
        m.axis = axis as u8;
        Self::split(l);
        Self::split(r);
    }
    fn new(pal: &[Lab]) -> Self {
        let mut nodes: Vec<_> = pal
            .iter()
            .enumerate()
            .map(|(i, &color)| Node {
                color,
                index: i as u8,
                axis: 0,
            })
            .collect();
        Self::split(&mut nodes);
        Self(nodes)
    }
    pub fn nearest(&self, x: Lab) -> (u8, f32) {
        self.nearest_bounded(x, f32::INFINITY)
    }
    // The bound must be an actual candidate distance. Start one ULP
    // above it so nearest-color ties retain the regular traversal order.
    pub fn nearest_bounded(&self, x: Lab, bound: f32) -> (u8, f32) {
        fn visit(nodes: &[Node], x: Lab, best: &mut (u8, f32)) {
            if nodes.is_empty() {
                return;
            }
            let (left, rest) = nodes.split_at(nodes.len() / 2);
            let (mid, right) = rest.split_first().unwrap();
            let d = distance(mid.color, x);
            if d < best.1 {
                *best = (mid.index, d);
            }
            let delta = x[mid.axis as usize] - mid.color[mid.axis as usize];
            let (near, far) = if delta < 0. {
                (left, right)
            } else {
                (right, left)
            };
            visit(near, x, best);
            if delta * delta < best.1 {
                visit(far, x, best);
            }
        }
        let mut best = (0, if bound.is_finite() && bound >= 0.0 { f32::from_bits(bound.to_bits() + 1) } else { bound });
        visit(&self.0, x, &mut best);
        best
    }
}

#[derive(Clone, Default)]
struct Bucket {
    sum: [f64; 3],
    sq: [f64; 3],
    n: usize,
}
impl Bucket {
    fn add(&mut self, p: Lab) {
        for (i, v) in p.into_iter().enumerate() {
            self.sum[i] += v as f64;
            self.sq[i] += (v as f64).powi(2);
        }
        self.n += 1;
    }
    fn mean(&self) -> Lab {
        self.sum.map(|s| (s / self.n as f64) as f32)
    }
    fn variance(&self) -> (f64, usize) {
        (0..3)
            .map(|i| (self.sq[i] - self.sum[i].powi(2) / self.n as f64, i))
            .max_by(|a, b| a.0.total_cmp(&b.0))
            .unwrap()
    }
}

// One deterministic sample per stratum. Using the high product avoids
// periodic low LCG bits when the interval size is a power of two.
pub fn samples(pixels: usize, stride: usize) -> impl Iterator<Item = usize> {
    let mut state = 17u32;
    (0..pixels).step_by(stride).map(move |base| {
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        base + ((u128::from(state) * (pixels - base).min(stride) as u128) >> 32) as usize
    })
}

pub struct Palette {
    pub rgb: Vec<Rgb>,
    pub tree: Tree,
    pub cols: Vec<Lab>,
    pub noise: f32,
    pub exact: bool,
}
impl Palette {
    pub fn train(data: &[u8], lut: &[f32; 256]) -> Self {
        // Check the original pixels, since the sampler can miss a rare
        // highlight or an entire one-frame overlay.
        let mut seen = std::collections::HashSet::new();
        let mut rgb = Vec::new();
        for chunk in data.chunks_exact(3) {
            let c = [chunk[0], chunk[1], chunk[2]];
            if rgb.last() != Some(&c) && seen.insert(c) {
                rgb.push(c);
                if rgb.len() > 255 {
                    break;
                }
            }
        }
        if rgb.len() <= 255 {
            let cols: Vec<_> = rgb.iter().map(|c| lab(c, lut)).collect();
            return Self {
                rgb,
                tree: Tree::new(&cols),
                cols,
                noise: 0.,
                exact: true,
            };
        }
        let pixels = data.len() / 3;
        let stride = (pixels / 90000).max(1);
        let rgb = data;
        let mut flat = 0;
        let mut points: Vec<_> = samples(pixels, stride)
            .map(|i| {
                let p = lab(&rgb[3 * i..3 * i + 3], lut);
                if i + 1 < pixels && distance(p, lab(&rgb[3 * (i + 1)..3 * (i + 1) + 3], lut)) < 0.5 {
                    flat += 1;
                }
                p
            })
            .collect();
        let boost = if flat * 5 > 4 * points.len() { 1.5 } else { 1. };
        for p in &mut points {
            p[0] *= boost;
        }
        let stats = |p: &[Lab]| {
            let mut b = Bucket::default();
            for &x in p {
                b.add(x);
            }
            b
        };
        let mut bins = vec![(stats(&points), points)];
        while bins.len() < 255 {
            let (j, (v, k)) = bins
                .iter()
                .enumerate()
                .map(|(j, (b, _))| (j, b.variance()))
                .max_by(|a, b| a.1 .0.total_cmp(&b.1 .0))
                .unwrap();
            if v < 1e-6 {
                break;
            }
            let (b, all) = bins.swap_remove(j);
            let mid = b.sum[k] / b.n as f64;
            let (a, c): (Vec<_>, Vec<_>) = all.into_iter().partition(|p| (p[k] as f64) < mid);
            if a.is_empty() || c.is_empty() {
                bins.push((b, [a, c].concat()));
                break;
            }
            bins.push((stats(&a), a));
            bins.push((stats(&c), c));
        }
        let mut cols: Vec<_> = bins.iter().map(|(b, _)| b.mean()).collect();
        // Group only exact duplicates. Replay assignments in sample order
        // so the floating-point reductions stay identical to a full search.
        let mut unique = Vec::new();
        let mut seen = std::collections::HashMap::new();
        let ids: Vec<_> = bins
            .iter()
            .flat_map(|(_, points)| points)
            .map(|&p| {
                *seen.entry(p.map(f32::to_bits)).or_insert_with(|| {
                    unique.push(p);
                    unique.len() - 1
                })
            })
            .collect();
        for _ in 0..6 {
            let tree = Tree::new(&cols);
            let mut sums = vec![Bucket::default(); cols.len()];
            let nearest: Vec<_> = unique.iter().map(|&p| tree.nearest(p).0).collect();
            for &i in &ids {
                let b = &mut sums[nearest[i] as usize];
                for (s, x) in b.sum.iter_mut().zip(unique[i]) {
                    *s += x as f64;
                }
                b.n += 1;
            }
            let mut worst = Vec::new();
            if sums.iter().any(|b| b.n == 0) {
                worst.extend(
                    unique
                        .iter()
                        .zip(&nearest)
                        .map(|(&p, &i)| (distance(p, cols[i as usize]), p)),
                );
                worst.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
            }
            for (c, b) in cols.iter_mut().zip(sums) {
                if b.n > 0 {
                    *c = b.mean();
                } else if let Some((_, p)) = worst.pop() {
                    *c = p;
                }
            }
        }
        let rgb: Vec<_> = cols
            .into_iter()
            .map(|mut p| {
                p[0] /= boost;
                srgb(p)
            })
            .collect();
        // Rounding can merge centroids. Fill duplicates with the most
        // poorly represented distinct colors from the training samples.
        let mut seen = std::collections::HashSet::new();
        let mut rgb: Vec<_> = rgb.into_iter().filter(|&c| seen.insert(c)).collect();
        if rgb.len() < 255 {
            let labs: Vec<_> = rgb.iter().map(|c| lab(c, lut)).collect();
            let tree = Tree::new(&labs);
            let mut residuals: Vec<_> = unique
                .iter()
                .map(|&p| {
                    let x = [p[0] / boost, p[1], p[2]];
                    (tree.nearest(x).1, x)
                })
                .collect();
            while rgb.len() < 255 {
                let Some(&(d, x)) = residuals.iter().max_by(|a, b| a.0.total_cmp(&b.0)) else {
                    break;
                };
                if d < 1e-8 {
                    break;
                }
                let c = srgb(x);
                if seen.insert(c) {
                    rgb.push(c);
                }
                for (err, p) in &mut residuals {
                    *err = err.min(distance(x, *p));
                }
            }
        }
        let cols: Vec<_> = rgb.iter().map(|p| lab(p, lut)).collect();
        let tree = Tree::new(&cols);
        // Estimate the distortion of quantization alone in the original
        // (unweighted) space after rounding to displayable sRGB entries.
        let mut errors = 0.;
        let mut count = 0;
        for mut x in bins
            .iter()
            .flat_map(|(_, points)| points)
            .step_by(8)
            .copied()
        {
            x[0] /= boost;
            errors += tree.nearest(x).1;
            count += 1;
        }
        let noise = errors / count as f32;
        Self {
            rgb,
            tree,
            cols,
            noise,
            exact: false,
        }
    }
}

#[test]
fn samples_cover_columns_and_tail() {
    let idx: Vec<_> = samples(1024 * 512, 512).collect();
    assert_eq!(idx.len(), 1024);
    let cols: std::collections::HashSet<_> = idx.iter().map(|i| i % 1024).collect();
    assert!(cols.len() > 500);
    assert_eq!(samples(513, 256).last(), Some(512));
    assert!(samples(1024, 256)
        .zip(samples(1024, 256))
        .all(|(x, y)| x == y));
}

#[test]
fn bounded_nearest_preserves_ties() {
    assert_eq!(std::mem::size_of::<Node>(), 16);
    let colors: Vec<_> = (0..255)
        .map(|i| [(i % 7) as f32, (i % 11) as f32, (i % 3) as f32])
        .collect();
    let tree = Tree::new(&colors);
    for &c in &colors {
        for p in [c, [c[0] + 0.5, c[1] - 0.5, c[2] + 0.5]] {
            let best = tree.nearest(p);
            assert_eq!(best, tree.nearest_bounded(p, best.1));
            assert_eq!(best, tree.nearest_bounded(p, distance(p, c)));
        }
    }
}
