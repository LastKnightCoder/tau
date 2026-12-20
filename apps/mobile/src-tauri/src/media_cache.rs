//! 在线媒体按资料库与插件配置隔离，分离轨依次下载后在阻塞线程合流。
mod mux;
mod peaks;

use crate::{
    library_resources::{self, ResourceScope},
    media_network, plugin_fetch, plugin_transport,
    setting::resolve_app_dir,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime},
};
use tauri::{ipc::Channel, AppHandle, WebviewWindow};
use tokio::sync::watch;

const CACHE_QUOTA: u64 = 2 * 1024 * 1024 * 1024;
const MAX_BYTES: u64 = CACHE_QUOTA / 2;
const CANCELLED: &str = "MEDIA_CACHE_CANCELLED";

fn hash_key(raw: &str) -> String {
    format!("{:x}", Sha256::digest(raw.as_bytes()))
}

#[derive(Deserialize)]
pub struct Context {
    database: String,
    generation: String,
}

impl Context {
    pub(crate) fn scope(&self) -> ResourceScope {
        ResourceScope {
            expected_database_name: self.database.clone(),
            expected_generation: self.generation.clone(),
            expected_source_id: None,
        }
    }
}

fn check_scope(app: &AppHandle, scope: &ResourceScope) -> Result<String, String> {
    let db = crate::database::open_active_database(app)?;
    library_resources::check_write_scope(&db, db.database_name(), Some(scope))?;
    library_resources::scope(&db, scope)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCacheResult {
    pub local_path: String,
    pub file_size: u64,
    pub cached: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCacheProgress {
    pub stage: String,
    pub percent: u8,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaStreamInput {
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCachePreparePayload {
    task_id: String,
    #[serde(flatten)]
    identity: Identity,
    kind: String,
    stream: Option<MediaStreamInput>,
    video: Option<MediaStreamInput>,
    audio: Option<MediaStreamInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    #[serde(default)]
    remote: bool,
    plugin_id: String,
    cache_key: String,
    media_ref: serde_json::Value,
}

fn target(app: &AppHandle, context: &Context, identity: &Identity) -> Result<PathBuf, String> {
    crate::provider_settings::validate_plugin_id(&identity.plugin_id)?;
    if identity.cache_key.is_empty() || !identity.media_ref.is_object() {
        return Err("MEDIA_CACHE_IDENTITY".into());
    }
    let source = check_scope(app, &context.scope())?;
    let settings = crate::setting::load_or_init_setting(app)?;
    crate::provider_settings::check_database(&settings, &context.database)?;
    let config = &settings["onlineVideo"]["configurations"][&identity.plugin_id];
    let mut key = serde_json::json!([
        source,
        context.database,
        context.generation,
        "video",
        "mp4",
        identity.plugin_id,
        identity.media_ref,
        identity.cache_key,
        config
    ]);
    if identity.remote {
        key = serde_json::json!([
            source,
            context.database,
            context.generation,
            "remote-video",
            identity.cache_key
        ]);
    }
    key.sort_all_objects();
    let dir = resolve_app_dir(app)?.join("online-media-cache");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{}.mp4", hash_key(&key.to_string()))))
}

fn cached(path: &Path) -> Option<MediaCacheResult> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_BYTES + 16 * 1024 * 1024 {
        return None;
    }
    if let Ok(file) = File::options().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
    Some(MediaCacheResult {
        local_path: path.to_string_lossy().into_owned(),
        file_size: meta.len(),
        cached: true,
    })
}

#[tauri::command]
pub fn media_cache_status(
    app: AppHandle,
    window: WebviewWindow,
    context: Context,
    payload: Identity,
    lease: Option<String>,
) -> Result<Option<MediaCacheResult>, String> {
    plugin_transport::window_allowed(&window)?;
    let path = target(&app, &context, &payload)?;
    let hit = cached(&path);
    if let (Some(lease), Some(_)) = (lease, &hit) {
        active_paths()
            .lock()
            .map_err(|_| CANCELLED)?
            .insert(lease, path);
    }
    Ok(hit)
}

#[tauri::command]
pub fn media_cache_remove(
    app: AppHandle,
    window: WebviewWindow,
    context: Context,
    payload: Identity,
    lease: Option<String>,
) -> Result<(), String> {
    plugin_transport::window_allowed(&window)?;
    let path = target(&app, &context, &payload)?;
    let mut paths = active_paths().lock().map_err(|_| CANCELLED)?;
    if paths
        .iter()
        .any(|(id, p)| *p == path && Some(id) != lease.as_ref())
    {
        return Err("MEDIA_CACHE_BUSY".into());
    }
    if path.exists() {
        fs::remove_file(&path).map_err(|_| "MEDIA_CACHE_IO")?;
    }
    if let Some(id) = lease {
        paths.remove(&id);
    }
    Ok(())
}

type Tasks = HashMap<String, watch::Sender<bool>>;
fn tasks() -> &'static Mutex<Tasks> {
    static TASKS: OnceLock<Mutex<Tasks>> = OnceLock::new();
    TASKS.get_or_init(Default::default)
}

pub(crate) fn invalidate() {
    if let Ok(mut paths) = active_paths().lock() {
        paths.clear();
    }
    if let Ok(map) = tasks().lock() {
        for task in map.values() {
            let _ = task.send(true);
        }
    }
}

#[tauri::command]
pub fn media_cache_cancel(window: WebviewWindow, task_id: String) -> Result<(), String> {
    plugin_transport::window_allowed(&window)?;
    if let Some(task) = tasks().lock().map_err(|_| CANCELLED)?.get(&task_id) {
        let _ = task.send(true);
    }
    Ok(())
}

struct Task(String);
impl Drop for Task {
    fn drop(&mut self) {
        if let Ok(mut map) = tasks().lock() {
            map.remove(&self.0);
        }
    }
}
struct Temporary(PathBuf);
impl Temporary {
    fn new(path: &Path) -> Self {
        Self(path.with_file_name(format!(".tmp-{}", uuid::Uuid::new_v4())))
    }
}
impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn active_paths() -> &'static Mutex<HashMap<String, PathBuf>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
    ACTIVE.get_or_init(Default::default)
}

fn is_playing(path: &Path) -> bool {
    active_paths()
        .lock()
        .map(|map| map.values().any(|p| p == path))
        .unwrap_or(true)
}

#[tauri::command]
pub fn media_cache_release(window: WebviewWindow, lease: String) -> Result<(), String> {
    plugin_transport::window_allowed(&window)?;
    active_paths().lock().map_err(|_| CANCELLED)?.remove(&lease);
    Ok(())
}

// 仅处理宿主创建的完整视频文件，不接受渲染端传入的文件路径。
#[tauri::command]
pub fn media_cache_manage(
    app: AppHandle,
    window: WebviewWindow,
    clear: bool,
) -> Result<u64, String> {
    plugin_transport::window_allowed(&window)?;
    let dir = resolve_app_dir(&app)?.join("online-media-cache");
    if !dir.exists() {
        return Ok(0);
    }
    let mut total = 0;
    for item in fs::read_dir(dir).map_err(|_| "MEDIA_CACHE_DIR")? {
        let item = item.map_err(|_| "MEDIA_CACHE_IO")?;
        let path = item.path();
        if !item.file_type().map_err(|_| "MEDIA_CACHE_IO")?.is_file()
            || path.extension().and_then(|x| x.to_str()) != Some("mp4")
            || !path
                .file_stem()
                .and_then(|x| x.to_str())
                .is_some_and(|key| key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            continue;
        }
        if clear && !is_playing(&path) {
            fs::remove_file(path).map_err(|_| "MEDIA_CACHE_IO")?;
        } else {
            total += item.metadata().map_err(|_| "MEDIA_CACHE_IO")?.len();
        }
    }
    Ok(total)
}

fn reserve(dir: &Path, additional: u64) -> Result<(), String> {
    let mut total = additional;
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        if entry.file_name().to_string_lossy().starts_with(".tmp-") {
            if additional == 0 {
                let _ = fs::remove_file(entry.path());
            }
            continue;
        }
        let info = entry.metadata().map_err(|e| e.to_string())?;
        total += info.len();
        files.push((
            info.modified().unwrap_or(SystemTime::UNIX_EPOCH),
            entry.path(),
            info.len(),
        ));
    }
    files.sort_by_key(|v| v.0);
    for (_, path, size) in files {
        if total <= CACHE_QUOTA {
            break;
        }
        if !is_playing(&path) && fs::remove_file(path).is_ok() {
            total -= size;
        }
    }
    if total > CACHE_QUOTA {
        return Err("MEDIA_CACHE_SPACE".into());
    }
    Ok(())
}

fn check_free(dir: &Path, size: u64) -> Result<(), String> {
    #[cfg(unix)]
    {
        let v = rustix::fs::statvfs(dir).map_err(|_| "MEDIA_CACHE_SPACE")?;
        if (v.f_bavail as u64).saturating_mul(v.f_frsize as u64) < size + 64 * 1024 * 1024 {
            return Err("MEDIA_CACHE_SPACE".into());
        }
    }
    Ok(())
}

async fn download(
    input: MediaStreamInput,
    path: &Path,
    max: u64,
    progress: impl Fn(u8),
) -> Result<u64, String> {
    use reqwest::header::{self, HeaderMap, HeaderName, HeaderValue};
    let mut url = url::Url::parse(&input.url).map_err(|_| "MEDIA_CACHE_URL")?;
    let mut headers = HeaderMap::new();
    for (key, value) in input.headers {
        let name = HeaderName::from_bytes(key.as_bytes()).map_err(|_| "MEDIA_CACHE_HEADER")?;
        if matches!(
            name,
            header::HOST
                | header::CONTENT_LENGTH
                | header::CONNECTION
                | header::TRANSFER_ENCODING
                | header::RANGE
        ) {
            return Err("MEDIA_CACHE_HEADER".into());
        }
        headers.insert(
            name,
            HeaderValue::from_str(&value).map_err(|_| "MEDIA_CACHE_HEADER")?,
        );
    }
    let mut redirects = 0;
    let response = loop {
        let response = media_network::client(&url)
            .await?
            .get(url.clone())
            .headers(headers.clone())
            .timeout(Duration::from_secs(600))
            .send()
            .await
            .map_err(plugin_fetch::network_failure)?;
        if !response.status().is_redirection() {
            break response;
        }
        redirects += 1;
        let next = response
            .headers()
            .get(header::LOCATION)
            .and_then(|s| s.to_str().ok())
            .and_then(|s| url.join(s).ok())
            .ok_or("MEDIA_CACHE_REDIRECT")?;
        if redirects > 5
            || (next.origin() != url.origin() && !headers.is_empty())
            || (url.scheme() == "https" && next.scheme() != "https")
        {
            return Err("MEDIA_CACHE_REDIRECT".into());
        }
        url = next;
    };
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("MEDIA_CACHE_HTTP: {}", response.status().as_u16()));
    }
    let expected = response.content_length();
    if expected.is_some_and(|size| size == 0 || size > max) {
        return Err("MEDIA_CACHE_SIZE".into());
    }
    let dir = path.parent().ok_or("MEDIA_CACHE_DIR")?;
    check_free(dir, expected.unwrap_or(8 * 1024 * 1024) * 2)?;
    let mut file = File::create_new(path).map_err(|_| "MEDIA_CACHE_IO")?;
    let mut validator = response
        .headers()
        .get(header::ETAG)
        .filter(|value| value.as_bytes().starts_with(b"\""))
        .cloned();
    let mut stream = response.bytes_stream();
    let mut size = 0u64;
    let mut last = 0;
    while let Some(chunk) = stream.next().await {
        let bytes = match chunk {
            Ok(bytes) => bytes,
            Err(error) => {
                // 只续传能证明仍是同一份原件的响应，避免把两次请求拼成损坏的媒体。
                let (Some(total), Some(etag)) = (expected, validator.take()) else {
                    return Err(plugin_fetch::network_failure(error).into());
                };
                if size == 0 || size >= total {
                    return Err("MEDIA_CACHE_INCOMPLETE".into());
                }
                let continued = media_network::client(&url)
                    .await?
                    .get(url.clone())
                    .headers(headers.clone())
                    .header(header::RANGE, format!("bytes={size}-"))
                    .header(header::IF_RANGE, etag.clone())
                    .timeout(Duration::from_secs(600))
                    .send()
                    .await
                    .map_err(plugin_fetch::network_failure)?;
                let range = format!("bytes {size}-{}/{total}", total - 1);
                if continued.status() != reqwest::StatusCode::PARTIAL_CONTENT
                    || continued.headers().get(header::ETAG) != Some(&etag)
                    || continued
                        .headers()
                        .get(header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok())
                        != Some(range.as_str())
                {
                    return Err("MEDIA_CACHE_INCOMPLETE".into());
                }
                stream = continued.bytes_stream();
                continue;
            }
        };
        size += bytes.len() as u64;
        if size > max {
            return Err("MEDIA_CACHE_SIZE".into());
        }
        if size - last >= 4 * 1024 * 1024 {
            last = size;
            check_free(dir, size)?;
            if let Some(len) = expected {
                progress((size * 100 / len).min(100) as u8);
            }
        }
        file.write_all(&bytes).map_err(|_| "MEDIA_CACHE_IO")?;
    }
    if size == 0 || expected.is_some_and(|len| len != size) {
        return Err("MEDIA_CACHE_INCOMPLETE".into());
    }
    Ok(size)
}

#[tauri::command]
pub async fn media_cache_prepare(
    app: AppHandle,
    window: WebviewWindow,
    context: Context,
    payload: MediaCachePreparePayload,
    on_progress: Channel<MediaCacheProgress>,
) -> Result<MediaCacheResult, String> {
    plugin_transport::window_allowed(&window)?;
    let (send, mut cancel) = watch::channel(false);
    {
        let mut map = tasks().lock().map_err(|_| CANCELLED)?;
        if map.contains_key(&payload.task_id) || map.len() >= 16 {
            return Err("MEDIA_CACHE_BUSY".into());
        }
        map.insert(payload.task_id.clone(), send);
    }
    let _task = Task(payload.task_id);
    let token = plugin_transport::host_token(&context.database)?;
    let path = target(&app, &context, &payload.identity)?;
    // 串行准入限制峰值空间，同一目标排队后共享已校验的结果。
    static SLOT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _permit = tokio::select! {permit=SLOT.lock()=>permit,_=cancel.changed()=>return Err(CANCELLED.into())};
    if *cancel.borrow() {
        return Err(CANCELLED.into());
    }
    plugin_transport::with_database(&token, &context.database, || Ok(()))?;
    if path != target(&app, &context, &payload.identity)? {
        return Err(CANCELLED.into());
    }
    if let Some(hit) = cached(&path) {
        return Ok(hit);
    }
    let dir = path.parent().ok_or("MEDIA_CACHE_DIR")?;
    reserve(dir, 0)?;
    let tmp = Temporary::new(&path);
    let report = move |stage: &str, percent| {
        let _ = on_progress.send(MediaCacheProgress {
            stage: stage.into(),
            percent,
        });
    };
    let download_all = async {
        match payload.kind.as_str() {
            "file" => {
                download(
                    payload.stream.ok_or("MEDIA_CACHE_STREAM")?,
                    &tmp.0,
                    MAX_BYTES,
                    |p| report("downloading", p),
                )
                .await?;
                Ok::<_, String>(None)
            }
            "split" => {
                let video = Temporary::new(&path);
                let audio = Temporary::new(&path);
                let bytes = download(
                    payload.video.ok_or("MEDIA_CACHE_VIDEO")?,
                    &video.0,
                    MAX_BYTES,
                    |p| report("downloading", p / 5 * 4),
                )
                .await?;
                let sound = download(
                    payload.audio.ok_or("MEDIA_CACHE_AUDIO")?,
                    &audio.0,
                    MAX_BYTES - bytes,
                    |p| report("downloading", 80 + p / 10),
                )
                .await?;
                check_free(dir, bytes + sound)?;
                Ok(Some((video, audio)))
            }
            _ => Err("MEDIA_CACHE_UNSUPPORTED".into()),
        }
    };
    let split = tokio::select! {result=download_all=>result?,_=cancel.changed()=>return Err(CANCELLED.into())};
    let memory = tokio::select! {permit=crate::plugin_files::memory_permit()=>permit?,_=cancel.changed()=>return Err(CANCELLED.into())};
    let cancelled = cancel.clone();
    let tmp = tauri::async_runtime::spawn_blocking(move || {
        let _memory = memory;
        if let Some((video, audio)) = split {
            report("muxing", 90);
            mux::remux_video_and_audio(&video.0, &audio.0, &tmp.0, |p| {
                if *cancelled.borrow() {
                    return Err(CANCELLED.into());
                }
                report("muxing", 90 + (p * 9.0) as u8);
                Ok(())
            })?;
        } else {
            mux::validate_mp4(&tmp.0, false)?;
        }
        Ok::<_, String>(tmp)
    })
    .await
    .map_err(|_| "MEDIA_CACHE_INTERRUPTED")??;
    if *cancel.borrow() || path != target(&app, &context, &payload.identity)? {
        return Err(CANCELLED.into());
    }
    let size = fs::metadata(&tmp.0).map_err(|_| "MEDIA_CACHE_IO")?.len();
    reserve(dir, size)?;
    plugin_transport::with_database(&token, &context.database, || {
        fs::rename(&tmp.0, &path).map_err(|_| "MEDIA_CACHE_IO".to_owned())
    })?;
    Ok(MediaCacheResult {
        local_path: path.to_string_lossy().into_owned(),
        file_size: size,
        cached: false,
    })
}

#[derive(Deserialize)]
pub struct AudioPeaksPayload {
    reference: String,
    buckets: Option<usize>,
}

#[tauri::command]
pub async fn media_audio_peaks(
    app: AppHandle,
    window: WebviewWindow,
    context: Context,
    payload: AudioPeaksPayload,
) -> Result<Vec<f32>, String> {
    plugin_transport::window_allowed(&window)?;
    if !payload.reference.starts_with("tau-resource:") {
        return Err("MEDIA_PEAKS_INVALID".into());
    }
    let memory = crate::plugin_files::memory_permit().await?;
    tauri::async_runtime::spawn_blocking(move || {
        let _memory = memory;
        peaks::peaks(
            &app,
            &context.scope(),
            &payload.reference,
            payload.buckets.unwrap_or(64).clamp(16, 256),
        )
    })
    .await
    .map_err(|_| "MEDIA_PEAKS_INTERRUPTED".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    #[tokio::test]
    async fn media_cache_resumes_only_matching_ranges_and_rejects_error_pages() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for (attempt,reply) in [
                "200 OK\r\nContent-Length: 6\r\nETag: \"one\"\r\n\r\nabc",
                "206 Partial Content\r\nETag: \"one\"\r\nContent-Range: bytes 3-5/6\r\nContent-Length: 3\r\n\r\ndef",
                "200 OK\r\nContent-Length: 13\r\n\r\n<html></html>",
            ].iter().enumerate(){
                let (mut socket,_)=listener.accept().unwrap();
                let request=BufReader::new(&socket).lines().map(|s|s.unwrap().to_lowercase()).take_while(|s|!s.is_empty()).collect::<Vec<_>>();
                if attempt==1{
                    assert!(request.iter().any(|v|v=="range: bytes=3-"));
                    assert!(request.iter().any(|v|v=="if-range: \"one\""));
                }
                write!(socket,"HTTP/1.1 {reply}").unwrap();
            }
        });
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&root).unwrap();
        let file = Temporary::new(&root.join("media"));
        let input = MediaStreamInput {
            url: format!("http://media-transport.test:{}/file", address.port()),
            headers: HashMap::new(),
        };
        download(input.clone(), &file.0, MAX_BYTES, |_| {})
            .await
            .unwrap();
        assert_eq!(fs::read(&file.0).unwrap(), b"abcdef");
        drop(file);
        let page = Temporary::new(&root.join("error"));
        download(input, &page.0, MAX_BYTES, |_| {}).await.unwrap();
        assert!(mux::validate_mp4(&page.0, false).is_err());
        drop(page);
        server.join().unwrap();
        fs::remove_dir(root).unwrap();
    }
}
