//! 一台验证设备一个可写视图。批次和滤波状态仅在该视图的 UI 线程上使用。
use std::cell::RefCell;
use tau_ink_core::Filter;

thread_local! {
    static STREAM: RefCell<Option<Filter>> = const { RefCell::new(None) };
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
    STREAM.with_borrow_mut(|stream| {
        if start {
            *stream = Some(Filter::default());
        }
        stream
            .as_mut()
            .is_some_and(|filter| filter.process(rows, mode, width, response, beta, curve))
    })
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
    let mut samples = vec![0.; len as usize];
    u8::from(
        env.get_float_array_region(&rows, 0, &mut samples).is_ok()
            && filter(
                &mut samples,
                start != 0,
                mode as u32,
                width,
                response,
                beta,
                curve as u32,
            )
            && env.set_float_array_region(&rows, 0, &samples).is_ok(),
    )
}
