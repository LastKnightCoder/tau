//! 隔离实验。每行四个 f32，输入 x/y/压力/毫秒，输出 x/y/直径/毫秒。
use std::f32::consts::TAU;

pub const MAX_SAMPLES: usize = 1_000_000;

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
            3..=7 if !self.moving => 1.0,
            3..=7 => alpha(4.0, dt),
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
        if !matches!(curve, 1 | 2)
            || mode > 7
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

        for row in rows.chunks_exact_mut(4) {
            let input = [row[0], row[1], row[3]];
            if let Some(previous) = self.previous {
                let dt = ((input[2] - previous[2]) * 0.001).max(0.0005);
                let mut advance = [0.0; 2];
                let weight = match mode {
                    0 => 1.0,
                    1 => alpha(8.0, dt),
                    _ => {
                        let speed = [(input[0] - previous[0]) / dt, (input[1] - previous[1]) / dt];
                        let follow = if mode == 7 {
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
                if mode == 7 {
                    self.position[0] += advance[0];
                    self.position[1] += advance[1];
                }
            } else {
                self.position = [row[0], row[1]];
            }
            self.previous = Some(input);
            row[..2].copy_from_slice(&self.position);
            if row[2] >= 0.0 {
                let p = row[2];
                let pressure = if curve == 2 {
                    p * p * (3.0 - 2.0 * p)
                } else {
                    p
                };
                row[2] = width * (1.0 + response * (1.5 * pressure - 0.75));
            } else {
                row[2] = width;
            }
        }
        true
    }
}
