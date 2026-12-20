//! 只生成绘制圆及其切线所需的几何，原始采样与滤波结果不回写。
use super::MAX_SAMPLES;

type Point = [f32; 4];

fn midpoint(a: Point, b: Point) -> Point {
    std::array::from_fn(|k| (a[k] + b[k]) * 0.5)
}

fn control(rows: &[Point], i: usize) -> (Point, bool) {
    let mut p = rows[i];
    if i == 0 || i + 1 == rows.len() {
        return (p, true);
    }
    let a = rows[i - 1];
    let b = rows[i + 1];
    let (x, y) = (p[0] - a[0], p[1] - a[1]);
    let (u, v) = (b[0] - p[0], b[1] - p[1]);
    let dot = x * u + y * v;
    let product = ((x * x + y * y) * (u * u + v * v)).sqrt();
    // 反向、急转、原地加压与停笔保持原点。
    if dot <= 0.5 * product || p[3] - a[3] > 50.0 || b[3] - p[3] > 50.0 {
        return (p, true);
    }
    let q = midpoint(a, b);
    let dx = q[0] - p[0];
    let dy = q[1] - p[1];
    let shift = (dx * dx + dy * dy).sqrt();
    if shift > 1.5 {
        return (p, true);
    }
    let amount = (2.0 * dot / product - 1.0).min(1.0);
    let gain = 0.5 * amount * (0.5 / shift.max(0.5));
    p[0] += dx * gain;
    p[1] += dy * gain;
    p[2] += (q[2] - p[2]).clamp(-1.0, 1.0) * 0.55 * amount;
    (p, false)
}

// 在中心与半径同时做二次插值。直段只需终点，每个拐弯至多四段。
fn bend(a: Point, p: Point, b: Point, out: &mut Vec<f32>) {
    let middle = midpoint(a, b);
    let deviation =
        (p[0] - middle[0]).abs() + (p[1] - middle[1]).abs() + (p[2] - middle[2]).abs() * 0.5;
    let steps = ((deviation * 24.0).sqrt().ceil() as usize).clamp(1, 4);
    for i in 1..steps {
        let t = i as f32 / steps as f32;
        let s = 1.0 - t;
        let point: Point =
            std::array::from_fn(|k| s * s * a[k] + 2.0 * s * t * p[k] + t * t * b[k]);
        out.extend_from_slice(&point);
    }
    out.extend_from_slice(&b);
}

/// 输入为最近至多四个旧点和本批新点。返回本批已稳定前缀的浮点数长度。
/// 续批开头重发一个衔接点，供描线计算切线；上批未稳定的尾段由本批替换。
pub fn envelope(input: &[f32], previous: usize, out: &mut Vec<f32>) -> Option<usize> {
    out.clear();
    let (rows, rest) = input.as_chunks::<4>();
    if !rest.is_empty() || rows.len() > MAX_SAMPLES || previous > 4 || rows.len() <= previous {
        return None;
    }
    if rows.len() < 3 {
        out.extend_from_slice(input);
        return Some(4);
    }
    let start = previous.saturating_sub(2).max(1);
    let left = control(rows, start - 1).0;
    let mut current = control(rows, start);
    if previous < 3 {
        out.extend_from_slice(&rows[0]);
    }
    let mut from = midpoint(left, current.0);
    out.extend_from_slice(&from);
    let mut stable = out.len();
    for i in start..rows.len() - 1 {
        let next = control(rows, i + 1);
        let to = midpoint(current.0, next.0);
        if current.1 {
            out.extend_from_slice(&current.0);
            out.extend_from_slice(&to);
        } else {
            bend(from, current.0, to, out);
        }
        if i + 2 < rows.len() {
            stable = out.len();
        }
        current = next;
        from = to;
    }
    out.extend_from_slice(rows.last()?);
    Some(stable)
}
