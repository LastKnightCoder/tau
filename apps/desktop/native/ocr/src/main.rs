mod runtime;
use image::RgbImage;
use runtime::Model;
use std::{
    fs,
    io::{Read, Write},
};
type P = [f32; 2];
fn cross(a: P, b: P, c: P) -> f32 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}
fn hull(mut pts: Vec<P>) -> Vec<P> {
    pts.sort_unstable_by(|a, b| a.partial_cmp(b).unwrap());
    let mut h = Vec::new();
    for _ in 0..2 {
        let bottom = h.len();
        for &p in &pts {
            while h.len() >= bottom + 2 && cross(h[h.len() - 2], h[h.len() - 1], p) <= 0. {
                h.pop();
            }
            h.push(p)
        }
        h.pop();
        pts.reverse()
    }
    h
}
fn rect(points: Vec<P>) -> ([P; 4], f32, f32) {
    let h = hull(points);
    let mut best = f32::MAX;
    let mut result = ([[0.; 2]; 4], 0., 0.);
    for i in 0..h.len() {
        let [x, y] = h[i];
        let [u, v] = h[(i + 1) % h.len()];
        let l = (u - x).hypot(v - y);
        if l == 0. {
            continue;
        }
        let (mut a, mut b) = ((u - x) / l, (v - y) / l);
        if b.abs() > a.abs() {
            (a, b) = (b, -a)
        }
        if a < 0. {
            a = -a;
            b = -b
        }
        let (mut left, mut top, mut right, mut bottom) = (1e6f32, 1e6f32, -1e6f32, -1e6f32);
        for &[x, y] in &h {
            let p = a * x + b * y;
            let q = a * y - b * x;
            left = left.min(p);
            right = right.max(p);
            top = top.min(q);
            bottom = bottom.max(q)
        }
        let area = (right - left) * (bottom - top);
        if area < best {
            best = area;
            let pt = |p, q| [p * a - q * b, p * b + q * a];
            result = (
                [
                    pt(left, top),
                    pt(right, top),
                    pt(right, bottom),
                    pt(left, bottom),
                ],
                right - left,
                bottom - top,
            )
        }
    }
    result
}
fn boxes(pred: &[f32], w: usize, h: usize, sx: f32, sy: f32) -> Vec<[P; 4]> {
    assert_eq!(pred.len(), w * h);
    let mut seen = vec![false; pred.len()];
    let mut out = Vec::new();
    for start in 0..pred.len() {
        if seen[start] || pred[start] <= 0.2 {
            continue;
        }
        let mut todo = vec![start];
        seen[start] = true;
        let mut points = Vec::new();
        let mut sum = 0.;
        while let Some(i) = todo.pop() {
            let (x, y) = (i % w, i / w);
            points.push([x as f32, y as f32]);
            sum += pred[i];
            for yy in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for xx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    let j = yy * w + xx;
                    if !seen[j] && pred[j] > 0.2 {
                        seen[j] = true;
                        todo.push(j)
                    }
                }
            }
        }
        if points.len() < 10 {
            continue;
        }
        let (p, a, b) = rect(points);
        if a.min(b) < 3. || sum / (a * b) < 0.4 {
            continue;
        }
        let r = 1.4 * a * b / (2. * (a + b));
        let mut expanded = Vec::new();
        for [x, y] in p {
            for k in 0..32 {
                let t = k as f32 * std::f32::consts::TAU / 32.;
                expanded.push([
                    (x.round() + r * t.cos()).round(),
                    (y.round() + r * t.sin()).round(),
                ])
            }
        }
        let quad = rect(expanded)
            .0
            .map(|[x, y]| [(x * sx).round(), (y * sy).round()]);
        out.push(quad)
    }
    out.sort_by_key(|p| (p[0][1] + p[2][1]) as i32);
    out
}
fn pixel(im: &RgbImage, x: f32, y: f32) -> [f32; 3] {
    let x = x.clamp(0., (im.width() - 1) as f32);
    let y = y.clamp(0., (im.height() - 1) as f32);
    let (i, j) = (x as u32, y as u32);
    let (u, v) = ((i + 1).min(im.width() - 1), (j + 1).min(im.height() - 1));
    let (dx, dy) = (x - i as f32, y - j as f32);
    let p = im.get_pixel(i, j);
    let q = im.get_pixel(u, j);
    let r = im.get_pixel(i, v);
    let s = im.get_pixel(u, v);
    std::array::from_fn(|k| {
        ((1. - dy) * ((1. - dx) * p[k] as f32 + dx * q[k] as f32)
            + dy * ((1. - dx) * r[k] as f32 + dx * s[k] as f32))
            .round()
    })
}
fn line(im: &RgbImage, p: [P; 4], rec: &Model, chars: &[String]) -> String {
    let [x, y] = p[0];
    let (u, v) = (p[1][0] - x, p[1][1] - y);
    let (a, b) = (p[3][0] - x, p[3][1] - y);
    let w = u.hypot(v).floor();
    let h = a.hypot(b).floor();
    if w * h == 0. {
        return String::new();
    }
    let width = ((w * 48. / h) as usize).clamp(1, 3200);
    let stride = width.max(320);
    let mut data = vec![0.; stride * 48 * 3];
    for j in 0..48 {
        let fy = ((j as f32 + 0.5) / 48. - 0.5 / h).max(0.);
        for i in 0..width {
            let fx = ((i as f32 + 0.5) / width as f32 - 0.5 / w).max(0.);
            let rgb = pixel(im, x + fx * u + fy * a, y + fx * v + fy * b);
            for k in 0..3 {
                data[(k * 48 + j) * stride + i] = rgb[2 - k] / 127.5 - 1.
            }
        }
    }
    rec.run(data, 48, stride, |v| {
        assert_eq!(v.len() % chars.len(), 0);
        let mut prev = 0;
        let mut text = String::new();
        for row in v.chunks_exact(chars.len()) {
            let mut id = 0;
            for i in 1..row.len() {
                if row[i] > row[id] {
                    id = i
                }
            }
            if id != 0 && id != prev {
                text.push_str(&chars[id])
            }
            prev = id
        }
        text
    })
}
struct Engine {
    det: Model,
    rec: Model,
    chars: Vec<String>,
    limit: usize,
}
impl Engine {
    fn page(&self, png: &[u8]) -> Vec<serde_json::Value> {
        let im = image::load_from_memory(png).unwrap().into_rgb8();
        let (iw, ih) = (im.width() as f32, im.height() as f32);
        let scale = self.limit as f32 / iw.max(ih);
        let size = |d: f32| ((d * scale / 32.).round() as usize).max(1) * 32;
        let (w, h) = (size(iw), size(ih));
        let (sx, sy) = (iw / w as f32, ih / h as f32);
        let mut data = vec![0.; w * h * 3];
        for j in 0..h {
            for i in 0..w {
                let rgb = pixel(
                    &im,
                    (i as f32 + 0.5) * sx - 0.5,
                    (j as f32 + 0.5) * sy - 0.5,
                );
                for k in 0..3 {
                    data[(k * h + j) * w + i] =
                        (rgb[2 - k] / 255. - [0.485, 0.456, 0.406][k]) / [0.229, 0.224, 0.225][k]
                }
            }
        }
        let rects = self.det.run(data, h, w, |p| boxes(p, w, h, sx, sy));
        rects
            .into_iter()
            .filter_map(|p| {let text=line(&im,p,&self.rec,&self.chars); (!text.trim().is_empty()).then(||serde_json::json!({"text":text,"polygon":p.map(|[x,y]|serde_json::json!({"x":(x/iw).clamp(0.,1.),"y":(y/ih).clamp(0.,1.)}))}))})
            .collect::<Vec<_>>()
    }
}
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let get = |i: usize| args[i].parse::<usize>().unwrap();
    let (threads, jobs, limit) = (get(1) as i32, get(2), get(3));
    assert!((1..=4).contains(&jobs) && (1..=6).contains(&threads) && (736..=1280).contains(&limit));
    let engine = Engine {
        det: Model::new("det.onnx", threads),
        rec: Model::new("rec.onnx", threads),
        chars: serde_json::from_slice(&fs::read("dict.json").unwrap()).unwrap(),
        limit,
    };
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    // Each batch has a one-byte count followed by length-prefixed PNGs.
    let mut count = [0u8];
    while input.read_exact(&mut count).is_ok() {
        assert!((1..=jobs).contains(&(count[0] as usize)));
        let mut pages = Vec::new();
        for _ in 0..count[0] {
            let mut size = [0u8; 4];
            input.read_exact(&mut size).unwrap();
            let len = u32::from_le_bytes(size) as usize;
            assert!(len <= 24 * 1024 * 1024);
            let mut bytes = vec![0; len];
            input.read_exact(&mut bytes).unwrap();
            pages.push(bytes);
        }
        let results = std::thread::scope(|scope| {
            let tasks: Vec<_> = pages
                .iter()
                .map(|page| scope.spawn(|| engine.page(page)))
                .collect();
            tasks
                .into_iter()
                .map(|task| serde_json::json!({"blocks":task.join().unwrap()}))
                .collect::<Vec<_>>()
        });
        serde_json::to_writer(&mut output, &results).unwrap();
        writeln!(output).unwrap();
        output.flush().unwrap();
    }
}
