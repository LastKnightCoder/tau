//! 无压力自然笔的直径曲线。位置、时间和真实压力不在这里修改。
use std::collections::VecDeque;

type Point = [f32; 4];
const MAX_TAIL: usize = 96;
const LIFT: f32 = 5.5;
const ENTRY: f32 = 1.85;

fn ease(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[derive(Clone, Copy)]
struct Knot {
    point: Point,
    travel: f32,
    weight: f32,
}

#[derive(Clone, Copy, Default)]
struct Motion {
    previous: Option<Point>,
    travel: f32,
    direction: [f32; 2],
    speed: f32,
    turn: f32,
    straight: f32,
    count: usize,
}

impl Motion {
    fn advance(&mut self, point: Point, width: f32, scale: f32) -> Knot {
        self.count += 1;
        if let Some(old) = self.previous.replace(point) {
            let x = point[0] - old[0];
            let y = point[1] - old[1];
            let distance = (x * x + y * y).sqrt();
            if distance > 0.0001 {
                let step = distance / width;
                let dir = [x / distance, y / distance];
                let dt = point[3] - old[3];
                // 合并事件会带相同的毫秒时间。没有时间差时沿用最近笔速，停顿也不积墨。
                if dt > 0.0 && (dt <= 64.0 || self.travel == 0.0) {
                    let instant = (distance * scale / dt).min(3.5);
                    let k = if self.travel == 0.0 {
                        1.0
                    } else {
                        1.0 - (-(dt.min(24.0) / 21.0 + step.min(2.0) * 0.12)).exp()
                    };
                    self.speed += (instant - self.speed) * k;
                }
                if self.travel > 0.0 {
                    let cos = dir[0] * self.direction[0] + dir[1] * self.direction[1];
                    let bend = ease((0.94 - cos) / 0.8) * ease(step / 0.24);
                    self.turn = (self.turn * (-step / 0.95).exp()).max(bend);
                    if bend > 0.45 {
                        self.straight = 0.0;
                    }
                }
                self.direction = dir;
                self.straight += step;
                self.travel += step;
            }
        }
        let v = self.speed / 0.63;
        let weight = 0.54 + 0.65 / (1.0 + v * v) + 0.09 * self.turn;
        Knot {
            point,
            travel: self.travel,
            weight,
        }
    }

    // 压下时尚无法区分句点和长划，待走出笔头再固定起笔。
    fn dot(&self) -> f32 {
        (1.0 - ease((self.travel - 0.32) / 2.18)) * (1.0 - ease((self.count as f32 - 48.0) / 48.0))
    }

    fn lift(&self) -> (f32, f32) {
        let flick = ease((self.speed - 0.08) / 1.3);
        let length = (2.05 + (LIFT - 2.05) * flick)
            .min(self.travel * 0.47)
            .min(0.9 + self.straight * 0.85);
        (
            length,
            ease((self.travel - 0.55) / 2.6) * (0.62 + 0.18 * flick),
        )
    }
}

#[derive(Clone, Copy)]
struct Profile {
    width: f32,
    response: f32,
    end: f32,
    lift: f32,
    release: f32,
    entry: f32,
}

impl Profile {
    fn diameter(self, travel: f32, weight: f32, remaining: f32) -> f32 {
        let entry = ease(travel / ENTRY);
        let body = self.entry + (weight - self.entry) * entry;
        let tip = if self.lift > 0.0 {
            let t = ((self.end - travel) / self.lift).clamp(0.0, 1.0);
            // 笔尖保持非零，末端保留斜率，避免收成一颗小圆珠。
            self.release
                * (1.0 - t)
                * (1.0 - 0.58 * t)
                * ease(2.0 - remaining * (2.0 / MAX_TAIL as f32))
        } else {
            0.0
        };
        let target = (body * (1.0 - tip)).max(0.17);
        self.width * (1.0 + self.response * (target - 1.0))
    }

    fn segment(self, a: Knot, b: Knot, remaining: usize, out: &mut Vec<f32>) {
        let span = b.travel - a.travel;
        let mut emit = |t: f32| {
            let mut p = if t == 1.0 {
                b.point
            } else {
                std::array::from_fn(|i| a.point[i] + (b.point[i] - a.point[i]) * t)
            };
            p[2] = self.diameter(
                a.travel + span * t,
                if a.travel == 0.0 {
                    b.weight
                } else {
                    a.weight + (b.weight - a.weight) * t
                },
                remaining as f32 + 1.0 - t,
            );
            out.extend_from_slice(&p);
        };
        // 稀疏输入也要有笔腹。仅在起收处细分，不把长直线变成密集点阵。
        if span > 0.48 {
            let mut d = 0.36;
            while d < span && a.travel + d < ENTRY + 0.36 {
                emit(d / span);
                d += 0.36;
            }
            if self.lift > 0.0 && b.travel > self.end - self.lift {
                d = d.max(self.end - self.lift - a.travel);
                // 按最大提笔长度限制循环，避免极大坐标下浮点步进失效。
                for _ in 0..16 {
                    if d >= span {
                        break;
                    }
                    emit(d / span);
                    d += 0.36;
                }
            }
        }
        emit(1.0);
    }
}

/// 稳定部分只追加。只保留可能受提笔影响的短尾和一个衔接点。
#[derive(Default)]
pub struct MotionNib {
    body: Motion,
    pending: VecDeque<Knot>,
    scratch: Vec<f32>,
}

impl MotionNib {
    /// rows 来自 envelope。续批的首点与上批稳定末点重合，stable 以浮点数计。
    pub fn apply(
        &mut self,
        rows: &mut Vec<f32>,
        stable: usize,
        reset: bool,
        width: f32,
        response: f32,
        scale: f32,
    ) -> Option<usize> {
        let out = &mut self.scratch;
        let (points, rest) = rows.as_chunks::<4>();
        if !rest.is_empty()
            || stable < 4
            || stable > rows.len()
            || !stable.is_multiple_of(4)
            || !(0.1..=128.0).contains(&width)
            || !(0.0..=1.0).contains(&response)
            || !scale.is_finite()
            || scale <= 0.0
        {
            return None;
        }
        if reset {
            self.body = Motion::default();
            self.pending.clear();
            self.pending
                .push_back(self.body.advance(points[0], width, scale));
        }
        let first = *self.pending.front()?;
        let mut p = first.point;
        let profile = Profile {
            width,
            response,
            end: 0.0,
            lift: 0.0,
            release: 0.0,
            entry: 0.39,
        };
        p[2] = profile.diameter(first.travel, first.weight, 0.0);
        out.clear();
        out.extend_from_slice(&p);
        for &point in &points[1..stable / 4] {
            let next = self.body.advance(point, width, scale);
            self.pending.push_back(next);
            while self.pending.len() > 1
                && (self.pending.len() > MAX_TAIL + 1
                    || next.travel - self.pending[1].travel >= LIFT)
            {
                let start = self.pending.pop_front()?;
                profile.segment(start, self.pending[0], MAX_TAIL, out);
            }
        }
        let committed = if self.body.dot() > 0.0 { 0 } else { out.len() };
        let keep = self.pending.len();
        let mut trial = self.body;
        for &point in &points[stable / 4..] {
            self.pending.push_back(trial.advance(point, width, scale));
        }
        let (lift, release) = trial.lift();
        let tail = Profile {
            end: trial.travel,
            lift,
            release,
            entry: profile.entry + 0.49 * trial.dot(),
            ..profile
        };
        if committed == 0 {
            out[2] = tail.diameter(first.travel, first.weight, 0.0);
        }
        for i in 1..self.pending.len() {
            tail.segment(
                self.pending[i - 1],
                self.pending[i],
                self.pending.len() - i - 1,
                out,
            );
        }
        self.pending.truncate(keep);
        std::mem::swap(rows, out);
        Some(committed)
    }
}
