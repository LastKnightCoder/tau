//! 只在停笔时拟合一次。误判会改变笔迹，因此同时检查轨迹顺序与几何误差。
use std::f32::consts::{PI, TAU};
use std::ops::{Add, Mul, Sub};

#[derive(Clone, Copy)]
struct Point(f32, f32);

impl Add for Point {
    type Output = Self;
    fn add(self, rhs: Self) -> Self {
        Self(self.0 + rhs.0, self.1 + rhs.1)
    }
}
impl Sub for Point {
    type Output = Self;
    fn sub(self, rhs: Self) -> Self {
        Self(self.0 - rhs.0, self.1 - rhs.1)
    }
}
impl Mul<f32> for Point {
    type Output = Self;
    fn mul(self, k: f32) -> Self {
        Self(self.0 * k, self.1 * k)
    }
}
impl Point {
    fn dot(self, other: Self) -> f32 {
        self.0 * other.0 + self.1 * other.1
    }
    fn normal(self) -> Self {
        Self(-self.1, self.0)
    }
    fn length(self) -> f32 {
        self.dot(self).sqrt()
    }
}

/// 拟合后的采样仍使用输入坐标，配合等宽、无位置滤波的笔刷保存。
pub fn fit_shape(raw: &[f32], zoom: f32) -> Option<Vec<f32>> {
    let (rows, extra) = raw.as_chunks::<4>();
    if !((2..=4096).contains(&rows.len()) && extra.is_empty() && zoom > 0.0 && zoom <= 1e6) {
        return None;
    }
    let origin = Point(rows[0][0], rows[0][1]);
    let mut time = 0.0;
    let mut points = Vec::with_capacity(rows.len());
    for &[x, y, p, t] in rows {
        if !(x.abs() <= 1e7
            && y.abs() <= 1e7
            && (time..=1e8).contains(&t)
            && (p == -1.0 || (0.0..=1.0).contains(&p)))
        {
            return None;
        }
        time = t;
        let point = (Point(x, y) - origin) * zoom;
        if points
            .last()
            .is_none_or(|&prior| (point - prior).length() >= 0.75)
        {
            points.push(point);
        }
    }
    let end = *points.last()?;
    let span = end.length();
    let fitted = if span >= 28.0 && straight(&points, (span * 0.04).clamp(2.4, 10.0)) {
        vec![points[0], end]
    } else {
        closed(&points).or_else(|| arrow(&points))?
    };
    let mut output = Vec::with_capacity(4 * fitted.len());
    let pressure = if rows[0][2] == -1.0 { -1.0 } else { 0.5 };
    for (i, &p) in fitted.iter().enumerate() {
        let Point(x, y) = origin + p * (1.0 / zoom);
        if !(x.abs() <= 1e7 && y.abs() <= 1e7) {
            return None;
        }
        let elapsed = time * (i as f32 / (fitted.len() - 1) as f32);
        output.extend_from_slice(&[x, y, pressure, elapsed]);
    }
    Some(output)
}

fn straight(points: &[Point], tolerance: f32) -> bool {
    let start = points[0];
    let axis = points[points.len() - 1] - start;
    let span = axis.length();
    if span < 1.0 {
        return false;
    }
    let unit = axis * (1.0 / span);
    let mut farthest = 0.0_f32;
    for &p in points {
        let along = (p - start).dot(unit);
        if along < farthest - tolerance || (p - start).dot(unit.normal()).abs() > tolerance {
            return false;
        }
        farthest = farthest.max(along);
    }
    true
}

fn extreme(points: &[Point], score: impl Fn(Point) -> f32) -> Point {
    points
        .iter()
        .copied()
        .reduce(|a, b| if score(a) >= score(b) { a } else { b })
        .unwrap()
}

fn closed(points: &[Point]) -> Option<Vec<Point>> {
    if points.len() < 5 {
        return None;
    }
    let mut low = points[0];
    let mut high = low;
    let mut area = 0.;
    let mut length = 0.;
    let mut last = low;
    for &p in points {
        low = Point(p.0.min(low.0), p.1.min(low.1));
        high = Point(p.0.max(high.0), p.1.max(high.1));
        area += last.normal().dot(p);
        length += (p - last).length();
        last = p;
    }
    let span = high - low;
    let longest = span.0.max(span.1);
    let gap = last.length();
    if longest < 28. || gap > longest * 0.2 {
        return None;
    }
    length += gap;
    area = area.abs() * 0.5;
    let center = (low + high) * 0.5;
    let radius = (span.0 + span.1) * 0.25;
    if points.len() >= 10
        && (0.82..1.18).contains(&(area / (PI * radius * radius)))
        && length <= 1.3 * TAU * radius
    {
        let mut error = 0.;
        let mut peak = 0.0_f32;
        for &p in points {
            let deviation = ((p - center).length() / radius - 1.).abs();
            peak = peak.max(deviation);
            error += deviation * deviation;
        }
        if peak < 0.2 && error < 0.012 * points.len() as f32 {
            let count = ((radius * 50.).sqrt().ceil() as usize).clamp(48, 256);
            let start = (-center.1).atan2(-center.0);
            let mut circle: Vec<_> = (0..count)
                .map(|i| {
                    let (s, c) = (start + TAU * i as f32 / count as f32).sin_cos();
                    center + Point(c, s) * radius
                })
                .collect();
            circle.push(circle[0]);
            return Some(circle);
        }
    }
    rectangle(points, center, area, length)
}

fn rectangle(points: &[Point], center: Point, area: f32, length: f32) -> Option<Vec<Point>> {
    // 起笔可能在任意一条边上。先找对角线，再用其两侧的极值拟合互相垂直的边。
    let a = extreme(points, |p| (p - center).length());
    let c = extreme(points, |p| (p - a).length());
    let normal = (c - a).normal();
    let b = extreme(points, |p| (a - p).dot(normal));
    let d = extreme(points, |p| (p - a).dot(normal));
    let center = (a + b + c + d) * 0.25;
    let horizontal = (b - a) + (c - d);
    let vertical = (d - a) + (c - b);
    let axis = horizontal - vertical.normal();
    if axis.length() < 1. {
        return None;
    }
    let u = axis * (1. / axis.length());
    let v = u.normal();
    let w = horizontal.dot(u) * 0.5;
    let h = vertical.dot(v) * 0.5;
    if w.min(h) < 14. || !(0.8..1.2).contains(&(area / (w * h))) || length > 2.5 * (w + h) {
        return None;
    }
    let tolerance = (w.min(h) * 0.09).clamp(2.5, 12.);
    let on_edge = |p: Point| {
        let x = (p - center).dot(u).abs() - w * 0.5;
        let y = (p - center).dot(v).abs() - h * 0.5;
        x.max(y).abs() < tolerance
    };
    if !points
        .windows(2)
        .all(|pair| on_edge(pair[1]) && on_edge((pair[0] + pair[1]) * 0.5))
        || !on_edge(points[0])
    {
        return None;
    }
    let x = u * (w * 0.5);
    let y = v * (h * 0.5);
    Some(vec![
        center - x - y,
        center + x - y,
        center + x + y,
        center - x + y,
        center - x - y,
    ])
}

fn arrow(points: &[Point]) -> Option<Vec<Point>> {
    if points.len() < 5 {
        return None;
    }
    let tip = extreme(points, |p| p.length());
    let length = tip.length();
    if length < 28. {
        return None;
    }
    let tolerance = (length * 0.05).clamp(3., 12.);
    let near = |p: &Point| (*p - tip).length() <= tolerance;
    let first = points.iter().position(near)?;
    if !straight(&points[..=first], tolerance) {
        return None;
    }
    // 箭身之后应有两次向后折返，中间回到尖端。单侧回钩不能吸附成箭头。
    let head = &points[first..];
    let wing = head
        .iter()
        .position(|p| (*p - tip).length() > tolerance * 1.5)?;
    let turn = wing + head[wing..].iter().position(near)?;
    let extent = |p: Point| (p - tip).length();
    let a = extreme(&head[..turn], extent) - tip;
    let b = extreme(&head[turn..], extent) - tip;
    let u = tip * (1. / length);
    let v = u.normal();
    let short = a.length().min(b.length());
    let long = a.length().max(b.length());
    if short < tolerance * 1.5
        || short < long * 0.5
        || long > length * 0.55
        || a.dot(v) * b.dot(v) >= 0.
        || ![a, b]
            .iter()
            .all(|p| (0.44..0.96).contains(&(-p.dot(u) / p.length())))
    {
        return None;
    }
    for (part, arm) in [(&head[..turn], a), (&head[turn..], b)] {
        if part
            .iter()
            .any(|&p| (p - tip).dot(arm.normal()).abs() > tolerance * arm.length())
        {
            return None;
        }
    }
    let base = tip + u * ((a + b).dot(u) * 0.5);
    let half = v * ((a - b).dot(v) * 0.5);
    Some(vec![points[0], tip, base + half, tip, base - half])
}
