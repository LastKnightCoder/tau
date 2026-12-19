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
            || mode > 4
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
                let weight = match mode {
                    0 => 1.0,
                    1 => alpha(8.0, dt),
                    _ => {
                        // 旧笔保持原速度响应。新模式不让首段有效位移从静止状态缓慢起步。
                        let speed_weight = match mode {
                            3 | 4 if !self.moving => 1.0,
                            3 | 4 => alpha(4.0, dt),
                            _ => alpha(1.0, dt),
                        };
                        let speed = [(input[0] - previous[0]) / dt, (input[1] - previous[1]) / dt];
                        for (v, observed) in self.velocity.iter_mut().zip(speed) {
                            *v += speed_weight * (observed - *v);
                        }
                        self.moving |= input[..2] != previous[..2];
                        let [vx, vy] = self.velocity;
                        let mut rate = (vx * vx + vy * vy).sqrt();
                        if mode == 4 {
                            rate = rate.max(common_speed(speed, self.last_speed));
                            self.last_speed = speed;
                        }
                        alpha(3.0 + beta * rate, dt)
                    }
                };
                for (position, value) in self.position.iter_mut().zip(input) {
                    *position = if mode == 0 {
                        value
                    } else {
                        *position + weight * (value - *position)
                    };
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
