use ort_sys::*;
use std::{
    ffi::{CStr, CString},
    ptr::{null, null_mut},
};
pub struct Model {
    api: &'static OrtApi,
    env: *mut OrtEnv,
    s: *mut OrtSession,
    m: *mut OrtMemoryInfo,
    input: CString,
    output: CString,
}
// ORT CPU sessions allow concurrent Run calls with independent tensors.
unsafe impl Sync for Model {}
fn check(a: &OrtApi, st: OrtStatusPtr) {
    if !st.0.is_null() {
        unsafe { panic!("{:?}", CStr::from_ptr((a.GetErrorMessage)(st.0))) }
    }
}
impl Model {
    pub fn new(file: &str, threads: i32) -> Self {
        unsafe {
            static LIBRARY: std::sync::OnceLock<libloading::Library> = std::sync::OnceLock::new();
            let lib = LIBRARY.get_or_init(|| {
                libloading::Library::new(std::env::current_exe().unwrap().with_file_name(
                    std::env::consts::DLL_PREFIX.to_owned()
                        + "onnxruntime"
                        + std::env::consts::DLL_SUFFIX,
                ))
                .unwrap()
            });
            let base = lib
                .get::<unsafe extern "C" fn() -> *const OrtApiBase>(b"OrtGetApiBase")
                .unwrap()();
            let a = ((*base).GetApi)(23).as_ref().unwrap();
            let mut env = null_mut();
            let mut opts = null_mut();
            let mut s = null_mut();
            let mut alloc = null_mut();
            let mut m = null_mut();
            check(
                a,
                (a.CreateEnv)(
                    OrtLoggingLevel::ORT_LOGGING_LEVEL_WARNING,
                    c"ocr".as_ptr(),
                    &mut env,
                ),
            );
            check(a, (a.CreateSessionOptions)(&mut opts));
            check(a, (a.SetIntraOpNumThreads)(opts, threads));
            check(a, (a.SetInterOpNumThreads)(opts, 1));
            check(a, (a.DisableCpuMemArena)(opts));
            check(a, (a.DisableMemPattern)(opts));
            #[cfg(windows)]
            let name: Vec<u16> = file.encode_utf16().chain([0]).collect();
            #[cfg(not(windows))]
            let name = CString::new(file).unwrap();
            check(a, (a.CreateSession)(env, name.as_ptr(), opts, &mut s));
            (a.ReleaseSessionOptions)(opts);
            check(
                a,
                (a.CreateCpuMemoryInfo)(
                    OrtAllocatorType::OrtArenaAllocator,
                    OrtMemType::OrtMemTypeDefault,
                    &mut m,
                ),
            );
            check(a, (a.GetAllocatorWithDefaultOptions)(&mut alloc));
            let get = |is_input| {
                let mut p = null_mut();
                let f = if is_input {
                    a.SessionGetInputName
                } else {
                    a.SessionGetOutputName
                };
                check(a, f(s, 0, alloc, &mut p));
                let name = CStr::from_ptr(p).to_owned();
                check(a, (a.AllocatorFree)(alloc, p.cast()));
                name
            };
            Self {
                api: a,
                env,
                s,
                m,
                input: get(true),
                output: get(false),
            }
        }
    }
    pub fn run<T>(&self, mut x: Vec<f32>, h: usize, w: usize, read: impl FnOnce(&[f32]) -> T) -> T {
        unsafe {
            let a = self.api;
            let mut i = null_mut();
            let mut o = null_mut();
            let mut shape = null_mut();
            let mut len = 0;
            let mut data = null_mut();
            assert_eq!(x.len(), 3 * h * w);
            check(
                a,
                (a.CreateTensorWithDataAsOrtValue)(
                    self.m,
                    x.as_mut_ptr().cast(),
                    4 * x.len(),
                    [1, 3, h as i64, w as i64].as_ptr(),
                    4,
                    ONNXTensorElementDataType::ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
                    &mut i,
                ),
            );
            check(
                a,
                (a.Run)(
                    self.s,
                    null(),
                    &self.input.as_ptr(),
                    &i.cast_const(),
                    1,
                    &self.output.as_ptr(),
                    1,
                    &mut o,
                ),
            );
            check(a, (a.GetTensorTypeAndShape)(o, &mut shape));
            check(a, (a.GetTensorShapeElementCount)(shape, &mut len));
            check(a, (a.GetTensorMutableData)(o, &mut data));
            let result = read(std::slice::from_raw_parts(data.cast::<f32>(), len));
            (a.ReleaseTensorTypeAndShapeInfo)(shape);
            (a.ReleaseValue)(o);
            (a.ReleaseValue)(i);
            result
        }
    }
}
impl Drop for Model {
    fn drop(&mut self) {
        unsafe {
            (self.api.ReleaseSession)(self.s);
            (self.api.ReleaseMemoryInfo)(self.m);
            (self.api.ReleaseEnv)(self.env)
        }
    }
}
