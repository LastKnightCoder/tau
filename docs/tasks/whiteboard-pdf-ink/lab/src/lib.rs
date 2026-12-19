//! 隔离实验。每行四个 f32，输入 x/y/压力/毫秒，输出 x/y/直径/毫秒。
use std::f32::consts::TAU;

pub const MAX_SAMPLES: usize = 1_000_000;

#[derive(Default)]
pub struct Filter {
    previous: Option<[f32; 3]>,
    position: [f32; 2],
    velocity: [f32; 2],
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
    ) -> bool {
        if mode > 2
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
                        for axis in 0..2 {
                            let speed = (input[axis] - previous[axis]) / dt;
                            self.velocity[axis] += alpha(1.0, dt) * (speed - self.velocity[axis]);
                        }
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
                row[2] = width * (1.0 + response * (1.5 * row[2] - 0.75));
            } else {
                row[2] = width;
            }
        }
        true
    }
}

#[cfg(target_arch = "wasm32")]
mod web {
    use super::*;
    use std::cell::RefCell;

    thread_local! {
        static BATCH: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
        static FILTER: RefCell<Filter> = RefCell::new(Filter::default());
    }

    #[no_mangle]
    pub extern "C" fn prepare(points: usize) -> *mut f32 {
        if points == 0 || points > MAX_SAMPLES {
            return std::ptr::null_mut();
        }
        BATCH.with_borrow_mut(|rows| {
            rows.resize(points * 4, 0.0);
            rows.as_mut_ptr()
        })
    }

    #[no_mangle]
    pub extern "C" fn process(
        mode: u32,
        width: f32,
        response: f32,
        beta: f32,
        reset: bool,
    ) -> bool {
        FILTER.with_borrow_mut(|filter| {
            if reset {
                *filter = Filter::default();
            }
            BATCH.with_borrow_mut(|rows| filter.process(rows, mode, width, response, beta))
        })
    }
}
