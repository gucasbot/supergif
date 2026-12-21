use crate::color::{distance, Lab};

#[derive(Default, Clone, Copy)]
pub struct Target {
    pub x: Lab,
    pub penalty: f32,
    pub smooth: f32,
}

pub struct Model<'a> {
    pub colors: &'a [Lab],
    pub targets: &'a [Target],
    pub canvas: &'a mut [u8],
    pub lambda: f32,
}

// A trie of LZW phrase extensions. Children are keyed by the symbol that
// extends the pending prefix. Only an extension can avoid emitting that prefix.
#[derive(Clone, Copy, Default)]
struct Link {
    symbol: u8,
    sibling: u16,
}

impl Model<'_> {
    pub fn refine(&self, rect: &mut [u8], positions: impl Iterator<Item = usize>) -> f32 {
        let mut children = [0u16; 4096];
        let mut links = [Link::default(); 4096];
        let mut next = 258u16;
        let mut width = 9;
        let mut prefix = rect[0] as usize;
        let mut distortion = 0.;
        for (v, i) in rect.iter_mut().zip(positions).skip(1) {
            let old = self.canvas[i];
            let target = self.targets[i];
            let cost = |code: u8| {
                let color = if code == 255 { old } else { code };
                if color == 255 || (*v == 255 && color != old) {
                    return f32::INFINITY;
                }
                distance(target.x, self.colors[color as usize])
                    + if color == old { 0. } else { target.penalty }
            };
            let d0 = cost(*v);
            let weight = 1. - 0.90 * target.smooth;
            let bits = if next == 4096 { 24 } else { width };
            let mut best = d0 + weight * self.lambda * bits as f32;
            let mut child = children[prefix];
            let mut winner = 0;
            while child != 0 {
                let link = links[child as usize];
                let d = cost(link.symbol);
                // Among equivalent held symbols, keep a transparent run
                // intact even when the opaque extension was inserted later.
                let transparent = *v == 255 && link.symbol == 255;
                if d < best || (transparent && d == best) {
                    best = d;
                    winner = child;
                    if d <= d0 && (*v != 255 || transparent) {
                        break;
                    }
                }
                child = link.sibling;
            }
            if winner != 0 {
                *v = links[winner as usize].symbol;
                distortion += (best - d0) / weight;
                prefix = winner as usize;
                continue;
            }
            if next == 4096 {
                children.fill(0);
                next = 258;
                width = 9;
            } else {
                if next == 1 << width {
                    width += 1;
                }
                links[next as usize] = Link {
                    symbol: *v,
                    sibling: children[prefix],
                };
                children[prefix] = next;
                next += 1;
            }
            prefix = *v as usize;
        }
        distortion
    }
}

#[test]
fn held_tie_prefers_transparency_over_the_newest_child() {
    // Insert (0,255), then (0,1), then ask to hold canvas color 1.
    let mut rect = [0, 255, 0, 1, 0, 255];
    let mut canvas = [1; 6];
    canvas[3] = 255;
    let mut targets = [Target::default(); 6];
    targets[3].x = [10.; 3];
    targets[1].x = [10.; 3];
    targets[5].x = [10.; 3];
    let m = Model {
        colors: &[[0.; 3], [10.; 3]],
        targets: &targets,
        canvas: &mut canvas,
        lambda: 0.1,
    };
    m.refine(&mut rect, 0..6);
    assert_eq!(rect[5], 255);
}
