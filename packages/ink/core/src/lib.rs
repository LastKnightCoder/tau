//! 每行四个 f32，输入 x/y/压力/毫秒，输出 x/y/直径/毫秒。
mod motion;
mod outline;
mod shape;
mod stream;
pub use motion::MotionNib;
pub use outline::envelope;
pub use shape::fit_shape;
use std::f32::consts::TAU;
pub use stream::{Brush, StrokeStream};

const NATURAL_MOTION: u32 = 8;
// 平滑轮廓复用自然笔滤波结果，描线层单独调用 envelope。
const SMOOTH_OUTLINE: u32 = 9;
const BOUNDED_OUTLINE: u32 = 10;
const PRECISE_OUTLINE: u32 = 11;
const DETAILED_OUTLINE: u32 = 12;
const FINE_WRITING: u32 = 13;
const TURN_FOLLOW: u32 = 14;

pub const MAX_SAMPLES: usize = 1_000_000;
pub const MAX_SHORT_LINE_POINTS: usize = 32;

/// 仅在抬笔后判断一笔是否被滤波明显缩短。已提交的笔按原有模式重放。
pub fn shortened_line(input: &[f32], end_x: f32, end_y: f32, diameter: f32) -> bool {
    let (points, rest) = input.as_chunks::<4>();
    if !rest.is_empty() || !(2..=MAX_SHORT_LINE_POINTS).contains(&points.len()) {
        return false;
    }
    let [x, y, _, start] = points[0];
    let [u, v, pressure, end] = points[points.len() - 1];
    if pressure != 0.0 || !(0.0..=100.0).contains(&(end - start)) || end == start {
        return false;
    }
    let (dx, dy) = (u - x, v - y);
    let span = (dx * dx + dy * dy).sqrt();
    // 点按的轻微漂移和孤立的大跳点不扩张。
    if !(1.0..=24.0).contains(&span) {
        return false;
    }
    let radius = diameter * 0.5;
    let (ex, ey) = (u - end_x, v - end_y);
    let loss = (ex * dx + ey * dy) / span;
    // 细笔的终点可先于显著缩短落在圆头之外。粗笔覆盖了终点时，只保护有明显长度损失的线段。
    let uncovered = ex * ex + ey * ey > radius * radius;
    let shortened = span > diameter && loss >= span * 0.25;
    if !loss.is_finite() || loss <= 0.0 || !(uncovered || shortened) {
        return false;
    }
    let mut length = 0.0;
    let mut peak = 0.0_f32;
    let mut abrupt = false;
    for pair in points.windows(2) {
        let [px, py, p, t] = pair[0];
        let [qx, qy, _, next] = pair[1];
        let (sx, sy) = (qx - px, qy - py);
        // 中途断压、回折和偏离直线的转角都保留原滤波。
        if !(p > 0.0 && p <= 1.0 && next >= t)
            || sx * dx + sy * dy < 0.0
            || ((px - x) * dy - (py - y) * dx).abs() > radius.min(0.6) * span
        {
            return false;
        }
        let distance = (sx * sx + sy * sy).sqrt();
        peak = peak.max(p);
        // 轻触时的单帧位置跳变不能直接拉成长线。给浮点坐标的量化留出余量。
        abrupt |= distance > 2.0 * (next - t) + 0.001;
        length += distance;
    }
    length <= 1.05 * span && !(abrupt && peak <= 0.15)
}

#[derive(Default)]
pub struct Filter {
    previous: Option<[f32; 3]>,
    position: [f32; 2],
    velocity: [f32; 2],
    moving: bool,
    last_speed: [f32; 2],
    previous_projection: f32,
    previous_dt: f32,
    turn: f32,
    wobble: f32,
    tangent: [f32; 2],
    bearing: [f32; 2],
    corner: f32,
    last_step: [f32; 2],
    force: Option<Force>,
}

struct Force {
    value: f32,
    peak: f32,
    distance: f32,
    last_error: f32,
    previous_pressure: f32,
    pressure_run: f32,
}

impl Force {
    fn update(&mut self, pressure: f32, dt: f32, step: [f32; 2], width: f32, mode: u32) {
        let precise = mode >= PRECISE_OUTLINE;
        let mut slow = dt / (dt + 0.012);
        // 仅压低围绕当前压力来回摆动的微小偏差。短点与断续采样不做额外降噪。
        let error = pressure - self.value;
        if mode >= DETAILED_OUTLINE
            && error * self.last_error < 0.0
            && dt < 0.035
            && self.distance >= width
        {
            let jitter = (1.0 - error.abs().max(self.last_error.abs()) / 0.18).max(0.0);
            slow *= 1.0 - 0.8 * jitter;
        }
        if mode >= FINE_WRITING {
            // 只有原始压力和滞后量都继续向同一侧变化时才加快跟随。
            let change = pressure - self.previous_pressure;
            let continuing = self.pressure_run * change > 0.0;
            self.pressure_run = if dt >= 0.035 || dt <= 0.0 {
                0.0
            } else if continuing {
                self.pressure_run + change
            } else {
                change
            };
            if continuing
                && change * self.last_error > 0.0
                && change * error > 0.0
                && self.pressure_run != 0.0
                && self.distance >= width
            {
                let travel = ((self.pressure_run.abs() - 0.16) / 0.08).clamp(0.0, 1.0);
                let trend = travel * (self.last_error.abs().min(error.abs()) / 0.06).min(1.0);
                slow += (dt / (dt + 0.004) - slow) * trend;
            }
            self.previous_pressure = pressure;
        }
        self.last_error = error;
        // 持续减压后优先跟随提笔，避免把峰值压力拖到笔尾。
        let descending = ((self.peak - self.value) / 0.2).clamp(0.0, 1.0);
        let light = ((0.45 - pressure) / 0.3).clamp(0.0, 1.0);
        let change = ((self.value - pressure - 0.06) / 0.08).clamp(0.0, 1.0);
        let release = descending * light * change * (width - 2.0).clamp(0.0, 1.0);
        // 轻写时用相对峰值判断持续减压，单个掉压点没有前一段减压证据。
        let release = if precise && self.distance >= width && width > 2.0 {
            let fall =
                ((self.peak - self.value - 0.018) / (0.3 * self.peak).max(0.06)).clamp(0.0, 1.0);
            let lift = ((0.14 - pressure) / 0.12).clamp(0.0, 1.0);
            let gap = ((self.value - pressure) / 0.065).clamp(0.0, 1.0);
            release.max(fall * lift * gap)
        } else {
            release
        };
        let weight = slow + (1.0 - slow) * release;
        // 单次报零或突增不应让整个笔身骤然变细或变粗。
        let delta = weight * (pressure - self.value);
        let limit = ((14.0 + 16.0 * release) * dt).min(0.25);
        self.value += delta.clamp(-limit, limit);
        // 提笔后继续轻写时逐渐遗忘先前的重压，避免整笔后半段一直偏细。
        self.peak = self.value + (self.peak - self.value).max(0.0) * (0.24 / (0.24 + dt));
        self.distance = (self.distance + (step[0] * step[0] + step[1] * step[1]).sqrt()).min(width);
    }

    fn diameter(&self, width: f32, response: f32, mode: u32) -> f32 {
        let base = width * (1.0 + response * (1.5 * self.value - 0.75));
        // 需要真实的减压和移动。点、等宽笔和细线保留可见的圆头。
        // 连笔中途的谷值仍保留笔身，接近离纸时才施加额外收锋。
        let light = if mode >= FINE_WRITING {
            ((0.21 - self.value) / 0.19).clamp(0.0, 1.0)
        } else {
            (1.0 - self.value / 0.3).max(0.0)
        };
        let release = ((self.peak - self.value) / 0.3).min(1.0);
        let release = if mode >= PRECISE_OUTLINE {
            let lift = ((0.14 - self.value) / 0.12).clamp(0.0, 1.0);
            let fall = ((self.peak - self.value - 0.04) / 0.14).clamp(0.0, 1.0);
            release.max(lift * fall)
        } else {
            release
        };
        let room = ((width - 2.0) / 2.0).clamp(0.0, 1.0);
        base - (base - 1.0).max(0.0)
            * 0.8
            * response
            * room
            * (self.distance / width)
            * release
            * light
            * light
            * (3.0 - 2.0 * light)
    }
}

// 用相邻两段的速度差减弱细小摆动。长段、转折和不等间隔不能等量外推。
fn smooth_step(last: [f32; 2], step: [f32; 2], last_dt: f32, dt: f32) -> [f32; 2] {
    if last_dt <= 0.0 {
        return [0.0; 2];
    }
    let [a, b] = last;
    let [x, y] = step;
    let dot = a * x + b * y;
    if dot <= 0.0 {
        return [0.0; 2];
    }
    let peak = (a * a + b * b).max(x * x + y * y);
    let alignment = dot / dot.max((a * y - b * x).abs());
    let weight = 0.2 * alignment * (2.0 * dot).min(1.0) * (16.0 / peak).min(1.0);
    let before = dt.min(last_dt) / last_dt;
    let now = dt.min(last_dt) / dt;
    [
        weight * (before * a - now * x),
        weight * (before * b - now * y),
    ]
}

// 只压低相邻短段的法向摆动，沿书写方向不外推。停顿、反向和尖角保留原轨迹。
fn steady_normal(last: [f32; 2], step: [f32; 2], elapsed: f32) -> [f32; 2] {
    let [x, y] = step;
    let [u, v] = last;
    let dot = x * u + y * v;
    let cross = u * y - v * x;
    if dot <= cross.abs() || elapsed > 0.035 {
        return [0.0; 2];
    }
    let (a, b) = (u + x, v + y);
    let span = a * a + b * b;
    if !(f32::EPSILON..6.25).contains(&span) {
        return [0.0; 2];
    }
    let gain = (1.0 - cross.abs() / dot) * (1.0 - span / 6.25);
    let amount = 0.4 * gain * cross / span;
    [amount * b, -amount * a]
}

fn alpha(cutoff_hz: f32, dt: f32) -> f32 {
    let omega = TAU * cutoff_hz * dt;
    omega / (1.0 + omega)
}

// 同向连续运动可抵消折返前的惯性。一个孤立的异常点不能单独抬高速率下界。
fn common_speed([x, y]: [f32; 2], [u, v]: [f32; 2]) -> f32 {
    let dot = x * u + y * v;
    if dot <= 0.0 {
        return 0.0;
    }
    dot / (x * x + y * y).max(u * u + v * v).sqrt()
}

impl Filter {
    // 慢写只补连续两段共同方向上的滞后。反复横摆需要一段稳定行程才能重新加速。
    fn fine_axis(&mut self, [x, y]: [f32; 2], dt: f32) -> Option<([f32; 2], f32)> {
        let [a, b] = self.last_speed;
        let dot = a * x + b * y;
        self.wobble *= 0.045 / (dt + 0.045);
        if dot <= 0.0 || self.previous_dt.max(dt) >= 0.035 {
            return None;
        }
        let before = a * a + b * b;
        let now = x * x + y * y;
        let turn = (a * y - b * x) / (before * now).sqrt().max(f32::EPSILON);
        if turn * self.turn <= 0.0 {
            self.wobble = self.wobble.max(turn.abs());
        }
        let alignment = ((0.18 - self.wobble) / 0.13).clamp(0.0, 1.0);
        let peak = before.max(now).sqrt();
        let shared = dot / peak;
        // 微颤和孤立大跳点均不补偿。
        let strength = alignment
            * ((shared - 15.0) / 35.0).clamp(0.0, 1.0)
            * ((185.0 - peak) / 55.0).clamp(0.0, 1.0);
        if strength <= 0.0 {
            return None;
        }
        let axis = [a + x, b + y];
        let norm = axis[0] * axis[0] + axis[1] * axis[1];
        Some((axis, strength * alpha(32.0, dt) / norm))
    }

    // 用两个时间尺度的行笔方向确认转弯。单次横跳没有持续的转向证据。
    fn turn_axis(&mut self, [x, y]: [f32; 2], dt: f32) -> Option<([f32; 2], f32)> {
        if dt >= 0.035 || x * x + y * y > 260.0 * 260.0 {
            self.tangent = [0.0; 2];
            self.bearing = [0.0; 2];
            self.corner = 0.0;
            return None;
        }
        let [a, b] = self.tangent;
        let blend = dt / (dt + 0.011);
        let u = a + blend * (x - a);
        let v = b + blend * (y - b);
        self.tangent = [u, v];
        let [p, q] = self.bearing;
        let slow = dt / (dt + 0.033);
        self.bearing = [p + (u - p) * slow, q + (v - q) * slow];
        let norm = u * u + v * v;
        let prior = p * p + q * q;
        self.corner *= 0.032 / (0.032 + dt);
        if norm < 24.0 * 24.0 || (a * u + b * v) <= 0.0 || x * u + y * v <= 0.0 {
            return None;
        }
        if prior > 24.0 * 24.0 {
            let previous = (a * p + b * q) / ((a * a + b * b) * prior).sqrt().max(f32::EPSILON);
            let current = (u * p + v * q) / (norm * prior).sqrt();
            let alignment = current.max(previous);
            self.corner = self.corner.max(((0.76 - alignment) / 0.35).clamp(0.0, 1.0));
        }
        let speed = norm.sqrt();
        let trust =
            ((speed - 24.0) / 28.0).clamp(0.0, 1.0) * ((180.0 - speed) / 60.0).clamp(0.0, 1.0);
        Some(([u, v], trust * self.corner * alpha(24.0, dt) / norm))
    }

    fn follow_direction(&mut self, [x, y]: [f32; 2], beta: f32) -> Option<([f32; 2], f32)> {
        let [a, b] = self.last_speed;
        let shared = common_speed([x, y], [a, b]);
        if shared <= 0.0 || a * a + b * b < f32::EPSILON {
            self.turn = 0.0;
            return None;
        }
        // 只有连续两次转向一致才修正方向。孤立横跳不能带偏跟随轴。
        let peak = (x * x + y * y).max(a * a + b * b);
        let turn = (a * y - b * x) / peak;
        let bend = turn.clamp(self.turn.min(0.0), self.turn.max(0.0));
        self.turn = turn;

        // 收笔时最后一段可能很短。按前一段的同向位移给权，最多回看 25 ms。
        let travel = shared * self.previous_dt.min(0.025);
        let distance_gain = if travel > 4.0 {
            2.0 * (1.0 - 4.0 / travel)
        } else {
            0.0
        };
        // 高频采样时每段都短，用三段的共同速度判断是否在持续运动。
        let stable = self.previous_projection.min(shared);
        let confidence = (beta * stable / 36.0).min(1.0);
        let sustained_gain = confidence * confidence;
        Some((
            [a - b * bend, b + a * bend],
            distance_gain.max(sustained_gain),
        ))
    }

    fn adaptive_rate(&mut self, mode: u32, speed: [f32; 2], dt: f32) -> f32 {
        let weight = match mode {
            3..=SMOOTH_OUTLINE if !self.moving => 1.0,
            3..=SMOOTH_OUTLINE => alpha(4.0, dt),
            _ => alpha(1.0, dt),
        };
        for (v, observed) in self.velocity.iter_mut().zip(speed) {
            *v += weight * (observed - *v);
        }
        let [vx, vy] = self.velocity;
        let rate = (vx * vx + vy * vy).sqrt();
        if mode < 4 {
            return rate;
        }
        let previous = self.last_speed;
        let projected = common_speed(speed, previous);
        self.last_speed = speed;
        if mode == 4 {
            return rate.max(projected);
        }
        // 短时横跳不应提高跟随速度。连续三段同向时再加快跟随，保留真实折返。
        let [x, y] = speed;
        let instant = (x * x + y * y).sqrt();
        // 投影会低估弯钩速度，取投影与较慢一段速度的几何平均；反向仍为零。
        let [a, b] = previous;
        let projected = (projected * instant.min((a * a + b * b).sqrt())).sqrt();
        // 同向只维持了两段时按实际采样间隔给权，避免低采样率的转角收不回来。
        let pair_weight = alpha(4.0, dt + self.previous_dt);
        let pair_rate = if mode >= 6 && projected > 0.0 {
            // 用较短采样间隔估算连续位移。两段同向各走约 4 个纸面单位时，距离权重达到一半。
            let travel = projected * dt.min(self.previous_dt);
            let distance_squared = travel * travel;
            // 调和平均允许真实加速，单个突跳的贡献仍受上段方向限制。
            let supported = 2.0 * projected * instant / (projected + instant);
            (projected * pair_weight)
                .max(supported * (distance_squared / (distance_squared + 16.0)))
        } else {
            projected * pair_weight
        };
        self.previous_dt = dt;
        let sustained = projected.min(self.previous_projection).max(pair_rate);
        self.previous_projection = projected;
        let confidence = if instant > rate { rate / instant } else { 1.0 };
        (rate * confidence).max(sustained)
    }

    pub fn process(
        &mut self,
        rows: &mut [f32],
        mode: u32,
        width: f32,
        response: f32,
        beta: f32,
        curve: u32,
    ) -> bool {
        if !matches!(curve, 1..=3)
            || mode > TURN_FOLLOW
            || !(0.1..=128.0).contains(&width)
            || !(0.0..=1.0).contains(&response)
            || !(0.0..=1.0).contains(&beta)
            || !rows.len().is_multiple_of(4)
            || rows.len() > MAX_SAMPLES * 4
        {
            return false;
        }
        // 整批校验，坏事件不能污染下次回放的滤波器。
        let mut last = self.previous.map_or(0.0, |p| p[2]);
        for row in rows.chunks_exact(4) {
            if !(row[0].abs() <= 1e7
                && row[1].abs() <= 1e7
                && (last..=1e8).contains(&row[3])
                && (row[2] == -1.0 || (0.0..=1.0).contains(&row[2])))
            {
                return false;
            }
            last = row[3];
        }

        let precise = mode >= PRECISE_OUTLINE;
        let limit_correction = mode >= BOUNDED_OUTLINE;
        let brush_mode = mode;
        let mode = mode.min(SMOOTH_OUTLINE);
        for row in rows.chunks_exact_mut(4) {
            let input = [row[0], row[1], row[3]];
            let mut output = [input[0], input[1]];
            if let Some(previous) = self.previous {
                let last_dt = self.previous_dt;
                let prior = self.position;
                let dt = ((input[2] - previous[2]) * 0.001).max(0.0005);
                let mut advance = [0.0; 2];
                let weight = match mode {
                    0 => 1.0,
                    1 => alpha(8.0, dt),
                    _ => {
                        let speed = [(input[0] - previous[0]) / dt, (input[1] - previous[1]) / dt];
                        let fine_axis = if brush_mode >= FINE_WRITING {
                            self.fine_axis(speed, dt)
                        } else {
                            None
                        };
                        let turn_axis = if brush_mode == TURN_FOLLOW {
                            self.turn_axis(speed, dt)
                        } else {
                            None
                        };
                        let follow = if mode >= 7 {
                            self.follow_direction(speed, beta)
                        } else {
                            None
                        };
                        let rate = self.adaptive_rate(mode, speed, dt);
                        self.moving |= input[..2] != previous[..2];
                        let gain = beta * rate;
                        // 低速下连续几次同向的微小震动也可能只是噪声。保留快速段原来的跟随速度。
                        let gain = if mode >= 5 {
                            gain * (gain / 36.0).min(1.0)
                        } else {
                            gain
                        };
                        let weight = alpha(3.0 + gain, dt);
                        if let Some(([a, b], amount)) = follow {
                            // 只在有连续运动支持的方向上减小滞后。垂直于它的残差沿用原来的权重。
                            let dx = input[0] - self.position[0];
                            let dy = input[1] - self.position[1];
                            let projected = (dx * a + dy * b).max(0.0) / (a * a + b * b);
                            let fast = alpha(3.0 + gain + gain * amount, dt);
                            let step = (fast - weight) * projected;
                            advance = [step * a, step * b];
                            if let Some(([x, y], gain)) = fine_axis {
                                let residual = ((1.0 - weight) * dx - advance[0]) * x
                                    + ((1.0 - weight) * dy - advance[1]) * y;
                                let step = gain * residual.max(0.0);
                                advance[0] += x * step;
                                advance[1] += y * step;
                            }
                        }
                        if let Some(([x, y], gain)) = turn_axis {
                            let dx = (1.0 - weight) * (input[0] - self.position[0]) - advance[0];
                            let dy = (1.0 - weight) * (input[1] - self.position[1]) - advance[1];
                            let step = gain * (dx * x + dy * y).max(0.0);
                            advance[0] += step * x;
                            advance[1] += step * y;
                        }
                        weight
                    }
                };
                for (position, value) in self.position.iter_mut().zip(input) {
                    *position = if mode == 0 {
                        value
                    } else {
                        *position + weight * (value - *position)
                    };
                }
                if mode >= 7 {
                    self.position[0] += advance[0];
                    self.position[1] += advance[1];
                }
                output = self.position;
                if mode >= NATURAL_MOTION {
                    let step = [self.position[0] - prior[0], self.position[1] - prior[1]];
                    let correction = smooth_step(self.last_step, step, last_dt, dt);
                    let dx = input[0] - self.position[0];
                    let dy = input[1] - self.position[1];
                    let lag_sq = dx * dx + dy * dy;
                    // 已有半个纸面单位的滞后时逐渐退回原跟随位置，保护细环的收笔。
                    let mut gain = (2.0 - 4.0 * lag_sq).clamp(0.0, 1.0);
                    if limit_correction {
                        // 急停时上一段仍很长，沿用它的速度差会让笔尖越过停点再回弹。
                        let step_sq = step[0] * step[0] + step[1] * step[1];
                        let correction_sq =
                            correction[0] * correction[0] + correction[1] * correction[1];
                        let advance_sq = gain * gain * correction_sq;
                        if advance_sq > step_sq {
                            gain *= step_sq / advance_sq;
                        }
                    }
                    if precise {
                        let [x, y] = steady_normal(self.last_step, step, last_dt + dt);
                        output[0] += x;
                        output[1] += y;
                    }
                    self.last_step = step;
                    output[0] += gain * correction[0];
                    output[1] += gain * correction[1];
                }
            } else {
                self.position = output;
            }
            let prior = self.previous.replace(input);
            row[..2].copy_from_slice(&output);
            if curve == 3 && row[2] >= 0.0 && response > 0.0 {
                let force = self.force.get_or_insert(Force {
                    value: row[2],
                    peak: row[2],
                    distance: 0.0,
                    last_error: 0.0,
                    previous_pressure: row[2],
                    pressure_run: 0.0,
                });
                if let Some([x, y, t]) = prior {
                    force.update(
                        row[2],
                        (input[2] - t) * 0.001,
                        [input[0] - x, input[1] - y],
                        width,
                        brush_mode,
                    );
                }
                row[2] = force.diameter(width, response, brush_mode);
            } else if row[2] >= 0.0 {
                let p = row[2];
                let pressure = if curve == 2 {
                    p * p * (3.0 - 2.0 * p)
                } else {
                    p
                };
                row[2] = width * (1.0 + response * (1.5 * pressure - 0.75));
            } else {
                self.force = None;
                row[2] = width;
            }
        }
        true
    }
}
