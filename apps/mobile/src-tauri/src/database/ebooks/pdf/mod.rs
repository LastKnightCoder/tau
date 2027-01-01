//! PDFium 的所有入口（包括销毁）共用一把锁；每个会话持有打开的只读原件。
mod file;
mod page;
#[allow(
    non_camel_case_types,
    non_snake_case,
    non_upper_case_globals,
    dead_code
)]
mod ffi {
    include!(concat!(env!("OUT_DIR"), "/pdfium.rs"));
}
use super::*;
use ffi::*;
use file::Source;
use serde_json::json;
use std::{
    collections::HashMap,
    ffi::CString,
    ptr::null_mut,
    sync::{Mutex, OnceLock},
};
use tauri::WebviewWindow;

#[tauri::command]
pub fn pdf_available() -> bool {
    #[cfg(target_os = "ios")]
    {
        objc2::available!(ios = 17.0)
    }
    #[cfg(not(target_os = "ios"))]
    {
        true
    }
}

struct Document {
    raw: FPDF_DOCUMENT,
    source: Box<std::cell::RefCell<Source>>,
    count: i32,
}
// SAFETY: 句柄与回调存储共同移动，包含销毁在内的所有 PDFium 调用都持有全局锁。
unsafe impl Send for Document {}
impl Drop for Document {
    fn drop(&mut self) {
        unsafe { FPDF_CloseDocument(self.raw) }
    }
}
struct Session {
    doc: Document,
    context: DatabaseCommandContext,
    request: BookFileRequest,
}
fn sessions() -> &'static Mutex<HashMap<String, Session>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    SESSIONS.get_or_init(|| {
        if pdf_available() {
            unsafe { FPDF_InitLibrary() };
        }
        Mutex::new(HashMap::new())
    })
}
pub(crate) fn release_pdf_sessions() {
    if let Ok(mut sessions) = sessions().lock() {
        sessions.clear()
    }
}

fn wide(
    read: impl Fn(*mut std::ffi::c_void, std::os::raw::c_ulong) -> std::os::raw::c_ulong,
) -> Option<String> {
    let size = read(null_mut(), 0);
    if !(4..=131072).contains(&size) || size % 2 != 0 {
        return None;
    }
    let mut buf = vec![0u16; size as usize / 2];
    if read(buf.as_mut_ptr().cast(), size) != size {
        return None;
    }
    buf.pop();
    Some(String::from_utf16_lossy(&buf))
}

impl Document {
    fn open(source: Source, password: Option<String>) -> Result<Self, String> {
        if !pdf_available() {
            return Err("PDF_UNAVAILABLE".into());
        }
        let password = CString::new(password.unwrap_or_default()).map_err(|_| "PDF_PASSWORD")?;
        let source = Box::new(std::cell::RefCell::new(source));
        let mut access = Source::access(&source)?;
        unsafe {
            let raw = FPDF_LoadCustomDocument(&mut access, password.as_ptr());
            if raw.is_null() {
                source.borrow().check()?;
                return Err(if FPDF_GetLastError() as u32 == FPDF_ERR_PASSWORD {
                    "PDF_PASSWORD"
                } else {
                    "PDF_INVALID"
                }
                .into());
            }
            let doc = Self {
                raw,
                source,
                count: FPDF_GetPageCount(raw),
            };
            doc.source.borrow().check()?;
            if doc.count < 1 {
                return Err("PDF_INVALID".into());
            }
            Ok(doc)
        }
    }
    fn info(&self) -> Value {
        unsafe {
            json!({"pageCount":self.count,"revision":FPDF_GetSecurityHandlerRevision(self.raw),
            "permissions":FPDF_GetDocPermissions(self.raw) as u32,
            "title":wide(|ptr,n|FPDF_GetMetaText(self.raw,c"Title".as_ptr(),ptr,n)),
            "author":wide(|ptr,n|FPDF_GetMetaText(self.raw,c"Author".as_ptr(),ptr,n))})
        }
    }
    fn outline(&self) -> Value {
        let mut items = vec![];
        let mut seen = HashSet::new();
        unsafe {
            let mut stack = vec![(
                FPDFBookmark_GetFirstChild(self.raw, null_mut()),
                None::<usize>,
            )];
            while let Some((item, parent)) = stack.pop() {
                if item.is_null() || !seen.insert(item) || items.len() >= 20000 {
                    continue;
                }
                let title = wide(|ptr, n| FPDFBookmark_GetTitle(item, ptr, n));
                let mut dest = FPDFBookmark_GetDest(self.raw, item);
                if dest.is_null() {
                    let action = FPDFBookmark_GetAction(item);
                    if !action.is_null() {
                        dest = FPDFAction_GetDest(self.raw, action);
                    }
                }
                let index = if dest.is_null() {
                    -1
                } else {
                    FPDFDest_GetDestPageIndex(self.raw, dest)
                };
                items.push(json!({"title":title,"parent":parent,"index":index}));
                stack.push((FPDFBookmark_GetNextSibling(self.raw, item), parent));
                stack.push((
                    FPDFBookmark_GetFirstChild(self.raw, item),
                    Some(items.len() - 1),
                ));
            }
        }
        Value::Array(items)
    }
}

#[tauri::command]
pub async fn pdf_inspect(
    app: AppHandle,
    window: WebviewWindow,
    context: DatabaseCommandContext,
    reference: String,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let source = file::managed(&app, &context, &reference)?;
        let _guard = sessions().lock().map_err(|_| "PDF_BUSY")?;
        let doc = match Document::open(source, None) {
            Err(e) if e == "PDF_PASSWORD" => return Ok(json!({})),
            result => result?,
        };
        let info = doc.info();
        doc.source.borrow().check()?;
        Ok(info)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pdf_open(
    app: AppHandle,
    window: WebviewWindow,
    context: DatabaseCommandContext,
    payload: BookFileRequest,
    password: Option<String>,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    if payload.kind != BookKind::Pdf {
        return Err("PDF_INVALID".into());
    }
    let handle = app.clone();
    let scope = context.clone();
    let request = payload.clone();
    let book =
        tauri::async_runtime::spawn_blocking(move || original_book(&handle, &scope, &request))
            .await
            .map_err(|e| e.to_string())??;
    let path = if book.file_path.starts_with("tau-resource:") {
        None
    } else if !book.is_local
        && (book.remote_url.starts_with("https://") || book.remote_url.starts_with("http://"))
    {
        Some(
            crate::remote_resource_cache::remote_book(
                &app,
                &book.remote_url,
                &remote_key(&book),
                book.content_hash.as_deref(),
            )
            .await?,
        )
    } else {
        Some(library_resources::managed_source(
            &crate::setting::resolve_app_dir(&app)?,
            &book.file_path,
        )?)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let source = if let Some(path) = path {
            if let Some(expected) = book.content_hash.as_deref() {
                if !expected.eq_ignore_ascii_case(&hash_file_path(&path)?) {
                    return Err("EBOOK_ORIGINAL_CHANGED".into());
                }
            }
            Source::new(&path, None)?
        } else {
            file::managed(&app, &context, &book.file_path)?
        };
        original_book(&app, &context, &payload)?;
        let mut sessions = sessions().lock().map_err(|_| "PDF_BUSY")?;
        if sessions.len() >= 12 {
            return Err("PDF_BUSY".into());
        }
        let doc = Document::open(source, password)?;
        let id = uuid::Uuid::new_v4().to_string();
        let mut info = doc.info();
        doc.source.borrow().check()?;
        info["id"] = json!(id);
        sessions.insert(
            id,
            Session {
                doc,
                context,
                request: payload,
            },
        );
        Ok(info)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Task {
    Pages { start: i32, limit: i32 },
    Outline,
    Text { index: i32, geometry: bool },
    Links { index: i32 },
    Render { index: i32, region: page::Region },
    Fingerprint,
    Close,
}
#[tauri::command]
pub async fn pdf_call(
    window: WebviewWindow,
    app: AppHandle,
    id: String,
    task: Task,
) -> Result<tauri::ipc::Response, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let respond = |data: Value| Ok(tauri::ipc::Response::new(data.to_string()));
        if matches!(task, Task::Close) {
            sessions().lock().map_err(|_| "PDF_BUSY")?.remove(&id);
            return respond(Value::Null);
        }
        let (context, request) = {
            let map = sessions().lock().map_err(|_| "PDF_BUSY")?;
            let session = map.get(&id).ok_or("PDF_CLOSED")?;
            (session.context.clone(), session.request.clone())
        };
        original_book(&app, &context, &request)?;
        let map = sessions().lock().map_err(|_| "PDF_BUSY")?;
        let doc = &map.get(&id).ok_or("PDF_CLOSED")?.doc;
        doc.source.borrow().check()?;
        let value = match task {
            Task::Pages { start, limit } => doc.sizes(start, limit)?,
            Task::Outline => doc.outline(),
            Task::Text { index, geometry } => doc.page(index)?.text(geometry)?,
            Task::Links { index } => doc.page(index)?.links(doc.raw),
            Task::Render { index, region } => {
                let data = doc.page(index)?.render(region)?;
                doc.source.borrow().check()?;
                return Ok(tauri::ipc::Response::new(data));
            }
            Task::Fingerprint => {
                let source = doc.source.borrow().for_fingerprint()?;
                drop(map);
                let revision = source.fingerprint()?;
                original_book(&app, &context, &request)?;
                if !sessions().lock().map_err(|_| "PDF_BUSY")?.contains_key(&id) {
                    return Err("PDF_CLOSED".into());
                }
                return respond(json!(revision));
            }
            Task::Close => unreachable!(),
        };
        doc.source.borrow().check()?;
        respond(value)
    })
    .await
    .map_err(|e| e.to_string())?
}
