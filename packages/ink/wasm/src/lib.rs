#[cfg(target_arch = "wasm32")]
mod transfer;

#[cfg(target_arch = "wasm32")]
mod web {
    use std::cell::RefCell;
    use tau_ink_core::{Filter, MAX_SAMPLES};

    thread_local! {
        static BATCH: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
        static EDGE: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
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
    pub extern "C" fn shortened_line(end_x: f32, end_y: f32, diameter: f32) -> bool {
        BATCH.with_borrow(|input| tau_ink_core::shortened_line(input, end_x, end_y, diameter))
    }

    #[no_mangle]
    pub extern "C" fn envelope() -> usize {
        if envelope_tail(0) == 0 {
            return 0;
        }
        edge_len()
    }

    #[no_mangle]
    pub extern "C" fn envelope_tail(previous: usize) -> usize {
        BATCH.with_borrow(|input| {
            EDGE.with_borrow_mut(|out| tau_ink_core::envelope(input, previous, out).unwrap_or(0))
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
    ) -> bool {
        FILTER.with_borrow_mut(|filter| {
            if reset {
                *filter = Filter::default();
            }
            BATCH.with_borrow_mut(|rows| filter.process(rows, mode, width, response, beta, curve))
        })
    }
}
