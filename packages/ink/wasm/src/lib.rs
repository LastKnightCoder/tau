#[cfg(all(target_arch = "wasm32", feature = "lab-transfer"))]
#[path = "../../validation/transfer.rs"]
mod transfer;

#[cfg(target_arch = "wasm32")]
mod web {
    use std::cell::RefCell;
    use tau_ink_core::{Brush, StrokeStream, MAX_SAMPLES};

    thread_local! {
        static BATCH: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
        static EDGE: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
        static NIB: RefCell<tau_ink_core::MotionNib> = RefCell::new(tau_ink_core::MotionNib::default());
        static STREAM: RefCell<StrokeStream> = RefCell::new(StrokeStream::default());
    }

    #[no_mangle]
    pub extern "C" fn prepare(points: usize, previous: usize) -> *mut f32 {
        if points == 0 || previous > 4 || points > MAX_SAMPLES - previous {
            return std::ptr::null_mut();
        }
        BATCH.with_borrow_mut(|rows| {
            let keep = previous * 4;
            let Some(offset) = rows.len().checked_sub(keep) else {
                return std::ptr::null_mut();
            };
            if keep > 0 {
                rows.copy_within(offset.., 0);
            }
            rows.resize(keep + points * 4, 0.0);
            rows.as_mut_ptr()
        })
    }

    #[no_mangle]
    pub extern "C" fn shortened_line(end_x: f32, end_y: f32, diameter: f32) -> bool {
        BATCH.with_borrow(|input| tau_ink_core::shortened_line(input, end_x, end_y, diameter))
    }

    #[no_mangle]
    pub extern "C" fn fit_shape(zoom: f32) -> usize {
        BATCH.with_borrow(|input| {
            let Some(shape) = tau_ink_core::fit_shape(input, zoom) else {
                return 0;
            };
            EDGE.replace(shape);
            edge_len()
        })
    }

    #[no_mangle]
    pub extern "C" fn envelope(mode: u32) -> usize {
        if envelope_tail(0, mode) == 0 {
            return 0;
        }
        edge_len()
    }

    #[no_mangle]
    pub extern "C" fn envelope_tail(previous: usize, mode: u32) -> usize {
        BATCH.with_borrow(|input| {
            EDGE.with_borrow_mut(|out| {
                tau_ink_core::envelope(input, previous, out, mode).unwrap_or(0)
            })
        })
    }

    #[no_mangle]
    pub extern "C" fn motion_tip(
        stable: usize,
        reset: bool,
        width: f32,
        response: f32,
        scale: f32,
    ) -> i32 {
        NIB.with_borrow_mut(|nib| {
            EDGE.with_borrow_mut(|rows| {
                // 整个短点都可能属于暂态笔头，稳定长度为零是合法返回。
                nib.apply(rows, stable, reset, width, response, scale)
                    .and_then(|n| i32::try_from(n).ok())
                    .unwrap_or(-1)
            })
        })
    }

    #[no_mangle]
    pub extern "C" fn edge_len() -> usize {
        EDGE.with_borrow(Vec::len)
    }

    #[no_mangle]
    pub extern "C" fn edge_ptr() -> *const f32 {
        EDGE.with_borrow(|out| out.as_ptr())
    }

    #[no_mangle]
    pub extern "C" fn process(
        mode: u32,
        width: f32,
        response: f32,
        beta: f32,
        reset: bool,
        curve: u32,
        previous: usize,
    ) -> bool {
        if previous > 4 || (reset && previous != 0) {
            return false;
        }
        let brush = Brush {
            mode,
            width,
            response,
            beta,
            curve,
        };
        STREAM.with_borrow_mut(|stream| {
            BATCH.with_borrow_mut(|rows| {
                let Some(batch) = rows.get_mut(previous * 4..) else {
                    return false;
                };
                stream.process(batch, reset, brush)
            })
        })
    }
}
