//! 批次和滤波状态归当前原生输入视图的 UI 线程所有。
use std::cell::RefCell;
use tau_ink_core::{Brush, StrokeStream};

thread_local! {
    static OUTLINE: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    #[cfg(target_os = "android")]
    static SAMPLES: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static STREAM: RefCell<StrokeStream> = RefCell::new(StrokeStream::default());
}

const MAX_FLOATS: usize = 4 * 4096;

fn filter(
    rows: &mut [f32],
    start: bool,
    mode: u32,
    width: f32,
    response: f32,
    beta: f32,
    curve: u32,
) -> bool {
    let brush = Brush {
        mode,
        width,
        response,
        beta,
        curve,
    };
    STREAM.with_borrow_mut(|stream| stream.process(rows, start, brush))
}

#[cfg(target_os = "ios")]
#[no_mangle]
/// # Safety
/// 调用方在本次调用内独占传入的连续 Float 缓冲区，长度单位为元素。
pub unsafe extern "C" fn tau_ink_filter(
    rows: *mut f32,
    len: u32,
    start: u32,
    mode: u32,
    width: f32,
    response: f32,
    beta: f32,
    curve: u32,
) -> u32 {
    if rows.is_null() || len == 0 || len as usize > MAX_FLOATS || !rows.is_aligned() {
        return 0;
    }
    let samples = unsafe { std::slice::from_raw_parts_mut(rows, len as usize) };
    u32::from(filter(
        samples,
        start != 0,
        mode,
        width,
        response,
        beta,
        curve,
    ))
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_app_tauri_ink_1surface_InkNative_filter(
    env: jni::JNIEnv<'_>,
    _receiver: jni::objects::JObject<'_>,
    rows: jni::objects::JFloatArray<'_>,
    start: jni::sys::jboolean,
    mode: jni::sys::jint,
    width: f32,
    response: f32,
    beta: f32,
    curve: jni::sys::jint,
) -> jni::sys::jboolean {
    let Ok(len) = env.get_array_length(&rows) else {
        return 0;
    };
    if len <= 0 || len as usize > MAX_FLOATS {
        return 0;
    }
    SAMPLES.with_borrow_mut(|samples| {
        samples.resize(len as usize, 0.0);
        u8::from(
            env.get_float_array_region(&rows, 0, samples).is_ok()
                && filter(
                    samples,
                    start != 0,
                    mode as u32,
                    width,
                    response,
                    beta,
                    curve as u32,
                )
                && env.set_float_array_region(&rows, 0, samples).is_ok(),
        )
    })
}

#[cfg(target_os = "ios")]
#[no_mangle]
/// # Safety
/// 输入与输出分别指向 len 和 capacity 个 Float，调用期间互不重叠。
pub unsafe extern "C" fn tau_ink_fit_shape(
    input: *const f32,
    len: u32,
    zoom: f32,
    out: *mut f32,
    capacity: u32,
) -> u32 {
    if input.is_null()
        || !input.is_aligned()
        || out.is_null()
        || !out.is_aligned()
        || len as usize > MAX_FLOATS
    {
        return 0;
    }
    let rows = unsafe { std::slice::from_raw_parts(input, len as usize) };
    let Some(shape) = tau_ink_core::fit_shape(rows, zoom) else {
        return 0;
    };
    if shape.len() > capacity as usize {
        return 0;
    }
    unsafe { out.copy_from_nonoverlapping(shape.as_ptr(), shape.len()) };
    shape.len() as u32
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_app_tauri_ink_1surface_InkNative_fitShape(
    env: jni::JNIEnv<'_>,
    _receiver: jni::objects::JObject<'_>,
    input: jni::objects::JFloatArray<'_>,
    len: i32,
    zoom: f32,
    output: jni::objects::JFloatArray<'_>,
) -> i32 {
    if len <= 0 || len as usize > MAX_FLOATS {
        return 0;
    }
    SAMPLES.with_borrow_mut(|rows| {
        rows.resize(len as usize, 0.);
        if env.get_float_array_region(&input, 0, rows).is_err() {
            return 0;
        }
        let Some(shape) = tau_ink_core::fit_shape(rows, zoom) else {
            return 0;
        };
        if env
            .get_array_length(&output)
            .is_ok_and(|cap| shape.len() <= cap as usize)
            && env.set_float_array_region(&output, 0, &shape).is_ok()
        {
            shape.len() as i32
        } else {
            0
        }
    })
}

#[cfg(target_os = "ios")]
#[no_mangle]
/// # Safety
/// 调用期间 input 指向可读取的连续 len 个 Float，单位为元素。
pub unsafe extern "C" fn tau_ink_shortened_line(
    input: *const f32,
    len: u32,
    x: f32,
    y: f32,
    diameter: f32,
) -> u32 {
    if input.is_null()
        || !input.is_aligned()
        || len as usize > tau_ink_core::MAX_SHORT_LINE_POINTS * 4
    {
        return 0;
    }
    let rows = unsafe { std::slice::from_raw_parts(input, len as usize) };
    u32::from(tau_ink_core::shortened_line(rows, x, y, diameter))
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_app_tauri_ink_1surface_InkNative_shortenedLine(
    env: jni::JNIEnv<'_>,
    _receiver: jni::objects::JObject<'_>,
    input: jni::objects::JFloatArray<'_>,
    len: i32,
    x: f32,
    y: f32,
    diameter: f32,
) -> jni::sys::jboolean {
    let mut buf = [0.; tau_ink_core::MAX_SHORT_LINE_POINTS * 4];
    let Some(rows) = buf.get_mut(..len as usize) else {
        return 0;
    };
    u8::from(
        env.get_float_array_region(&input, 0, rows).is_ok()
            && tau_ink_core::shortened_line(rows, x, y, diameter),
    )
}

// 描线只借用最近四个已滤波点。返回长度和稳定段长度均按 Float 元素计。
fn outline(
    input: &[f32],
    previous: usize,
    mode: u32,
    emit: impl FnOnce(&[f32], usize) -> bool,
) -> usize {
    OUTLINE.with_borrow_mut(|out| {
        let Some(split) = tau_ink_core::envelope(input, previous, out, mode) else {
            return 0;
        };
        if emit(out, split) {
            out.len()
        } else {
            0
        }
    })
}

#[cfg(target_os = "ios")]
#[no_mangle]
/// # Safety
/// 调用方传入有效、互不重叠的输入片段、结果缓冲与稳定长度指针。仅在本次调用期间借用。
pub unsafe extern "C" fn tau_ink_envelope(
    input: *const f32,
    len: u32,
    previous: u32,
    mode: u32,
    out: *mut f32,
    capacity: u32,
    stable: *mut u32,
) -> u32 {
    if input.is_null()
        || !input.is_aligned()
        || out.is_null()
        || !out.is_aligned()
        || stable.is_null()
        || !stable.is_aligned()
        || len as usize > MAX_FLOATS + 16
    {
        return 0;
    }
    let rows = unsafe { std::slice::from_raw_parts(input, len as usize) };
    outline(rows, previous as usize, mode, |points, split| {
        if points.len() > capacity as usize {
            return false;
        }
        unsafe {
            out.copy_from_nonoverlapping(points.as_ptr(), points.len());
            stable.write(split as u32);
        }
        true
    }) as u32
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_app_tauri_ink_1surface_InkNative_envelope(
    env: jni::JNIEnv<'_>,
    _receiver: jni::objects::JObject<'_>,
    input: jni::objects::JFloatArray<'_>,
    offset: i32,
    len: i32,
    previous: i32,
    mode: i32,
    output: jni::objects::JFloatArray<'_>,
    stable: jni::objects::JIntArray<'_>,
) -> i32 {
    if offset < 0 || len <= 0 || len as usize > MAX_FLOATS + 16 {
        return 0;
    }
    SAMPLES.with_borrow_mut(|rows| {
        rows.resize(len as usize, 0.);
        if env.get_float_array_region(&input, offset, rows).is_err() {
            return 0;
        }
        outline(rows, previous as usize, mode as u32, |points, split| {
            env.set_float_array_region(&output, 0, points).is_ok()
                && env
                    .set_int_array_region(&stable, 0, &[split as i32])
                    .is_ok()
        }) as i32
    })
}
