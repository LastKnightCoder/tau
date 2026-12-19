//! 隔离实验。每行四个 f32，输入 x/y/压力/毫秒，输出 x/y/直径/毫秒。
use std::f32::consts::TAU;

pub const MAX_SAMPLES: usize = 1_000_000;

#[derive(Default)]
pub struct Filter {
    previous: Option<[f32; 3]>,
    position: [f32; 2],
    velocity: [f32; 2],
    moving: bool,
}

fn alpha(cutoff_hz: f32, dt: f32) -> f32 {
    let omega = TAU * cutoff_hz * dt;
    omega / (1.0 + omega)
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
            || mode > 3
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
                            3 if !self.moving => 1.0,
                            3 => alpha(4.0, dt),
                            _ => alpha(1.0, dt),
                        };
                        for axis in 0..2 {
                            let speed = (input[axis] - previous[axis]) / dt;
                            self.velocity[axis] += speed_weight * (speed - self.velocity[axis]);
                        }
                        self.moving |= input[..2] != previous[..2];
                        let [vx, vy] = self.velocity;
                        alpha(3.0 + beta * (vx * vx + vy * vy).sqrt(), dt)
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
