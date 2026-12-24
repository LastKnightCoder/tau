//! 回环会话只向播放器暴露随机路径，源地址与请求头只保留在内存中。
mod hls;
mod upstream;

use upstream::{http_url, stream_body, Source};

use crate::{media_cache::Context, plugin_transport};
use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full};
use hyper::{
    body::Incoming,
    header::{self, HeaderMap, HeaderValue},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    convert::Infallible,
    io,
    net::Ipv4Addr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter, State, WebviewWindow};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{watch, Mutex as AsyncMutex},
    task::JoinHandle,
    time::{timeout, timeout_at, Instant},
};
use url::Url;

const MAX_SESSIONS: usize = 16;
const REFRESH_TIMEOUT: Duration = Duration::from_secs(15);
const REFRESH_COOLDOWN: Duration = Duration::from_secs(10);
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const BAD_GATEWAY: StatusCode = StatusCode::BAD_GATEWAY;
const NOT_FOUND: StatusCode = StatusCode::NOT_FOUND;
const PLAYLIST_TYPE: &str = "application/vnd.apple.mpegurl; charset=utf-8";

type ProxyResult<T> = Result<T, StatusCode>;
type Body = UnsyncBoxBody<Bytes, io::Error>;
type Refresh = Arc<dyn Fn(RefreshRequest) -> bool + Send + Sync>;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Hls,
    Stream,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Open {
    kind: Mode,
    #[serde(flatten)]
    source: SourceInput,
    #[serde(default)]
    refreshable: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceInput {
    url: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    mime_type: Option<String>,
    expires_at: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    session_id: String,
    mode: Mode,
    url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RefreshRequest {
    session_id: String,
    request_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolution {
    session_id: String,
    request_id: String,
    ok: bool,
    #[serde(flatten)]
    source: Option<SourceInput>,
}

struct Pending {
    id: String,
    deadline: Instant,
    done: watch::Sender<()>,
}

struct Playback {
    source: Arc<Source>,
    version: u64,
    catalog: hls::Catalog,
    pending: Option<Pending>,
    last_refresh: Option<Instant>,
}

struct Session {
    token: String,
    mode: Mode,
    notify: Option<Refresh>,
    playback: Mutex<Playback>,
    reload: AsyncMutex<()>,
    closed: watch::Sender<bool>,
}

async fn cancelled(mut closed: watch::Receiver<bool>) {
    let _ = closed.wait_for(|v| *v).await;
}

impl Session {
    fn close(&self) {
        self.closed.send_replace(true);
        self.playback.lock().unwrap().pending = None;
    }

    fn snapshot(&self) -> (u64, Arc<Source>) {
        let p = self.playback.lock().unwrap();
        (p.version, p.source.clone())
    }

    fn resolve(&self, id: &str, next: Option<Source>) {
        let mut p = self.playback.lock().unwrap();
        if p.pending.as_ref().is_none_or(|pending| pending.id != id) {
            return;
        }
        if let Some(mut source) = next {
            if source.mime_type.is_none() {
                source.mime_type = p.source.mime_type.clone();
            }
            p.source = Arc::new(source);
            p.version += 1;
        }
        p.last_refresh = Some(Instant::now());
        // 释放发送端会唤醒同一轮刷新中等待的所有分片。
        p.pending = None;
    }

    async fn refresh(&self, observed: u64) -> bool {
        let Some(notify) = &self.notify else {
            return false;
        };
        let (id, deadline, mut done, leader) = {
            let mut p = self.playback.lock().unwrap();
            if p.version != observed {
                return true;
            }
            if *self.closed.borrow() {
                return false;
            }
            if p.pending
                .as_ref()
                .is_some_and(|pending| pending.deadline <= Instant::now())
            {
                p.pending = None;
            }
            let leader = p.pending.is_none();
            if leader {
                if p.last_refresh
                    .is_some_and(|last| last.elapsed() < REFRESH_COOLDOWN)
                {
                    return false;
                }
                p.pending = Some(Pending {
                    id: uuid::Uuid::new_v4().to_string(),
                    deadline: Instant::now() + REFRESH_TIMEOUT,
                    done: watch::channel(()).0,
                });
            }
            let pending = p.pending.as_ref().unwrap();
            (
                pending.id.clone(),
                pending.deadline,
                pending.done.subscribe(),
                leader,
            )
        };
        if leader
            && !notify(RefreshRequest {
                session_id: self.token.clone(),
                request_id: id.clone(),
            })
        {
            self.resolve(&id, None);
        }
        if timeout_at(deadline, done.changed()).await.is_err() {
            self.resolve(&id, None);
        }
        self.snapshot().0 != observed
    }

    fn route(&self, path: &str) -> Option<(usize, bool)> {
        match (self.mode, path) {
            (Mode::Stream, "media") => Some((0, false)),
            (Mode::Hls, "master.m3u8") => Some((0, true)),
            (Mode::Hls, _) => self
                .playback
                .lock()
                .unwrap()
                .catalog
                .route(path.strip_prefix("res/")?),
            _ => None,
        }
    }

    async fn playlist(
        &self,
        id: usize,
        version: u64,
        response: reqwest::Response,
    ) -> ProxyResult<String> {
        if response
            .content_length()
            .is_some_and(|len| len > hls::MAX_PLAYLIST_BYTES as u64)
        {
            return Err(BAD_GATEWAY);
        }
        let base = response.url().clone();
        let mut bytes = Vec::new();
        let mut chunks = response.bytes_stream();
        while let Some(chunk) = timeout(READ_TIMEOUT, chunks.next())
            .await
            .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        {
            let chunk = chunk.map_err(|_| BAD_GATEWAY)?;
            if bytes.len() + chunk.len() > hls::MAX_PLAYLIST_BYTES {
                return Err(BAD_GATEWAY);
            }
            bytes.extend_from_slice(&chunk);
        }
        let text = std::str::from_utf8(&bytes).map_err(|_| BAD_GATEWAY)?;
        let mut p = self.playback.lock().unwrap();
        if p.version != version || *self.closed.borrow() {
            return Err(BAD_GATEWAY);
        }
        p.catalog.rewrite(id, version, &self.token, &base, text)
    }

    async fn resource_url(&self, id: usize, version: u64, source: &Source) -> ProxyResult<Url> {
        let current = || {
            let p = self.playback.lock().unwrap();
            if p.version != version {
                return Err(BAD_GATEWAY);
            }
            Ok(p.catalog.current(id, version, &source.url))
        };
        let (found, url) = current()?;
        if id == found {
            return Ok(url);
        }
        // 只有刷新后的旧映射需要补读父清单，普通分片可并行流式读取。
        let _guard = self.reload.lock().await;
        let mut last = None;
        loop {
            let (parent, url) = current()?;
            if parent == id {
                return Ok(url);
            }
            if last == Some(parent) {
                return Err(BAD_GATEWAY);
            }
            last = Some(parent);
            let response = source.fetch(url, Method::GET, &HeaderMap::new()).await?;
            if !response.status().is_success() {
                return Err(response.status());
            }
            self.playlist(parent, version, response).await?;
        }
    }

    async fn serve(
        &self,
        id: usize,
        playlist: bool,
        method: Method,
        headers: &HeaderMap,
    ) -> ProxyResult<Response<Body>> {
        let (version, source) = self.snapshot();
        if source.expiring() {
            self.refresh(version).await;
        }
        let mut range = HeaderMap::new();
        if !playlist {
            for name in [header::RANGE, header::IF_RANGE] {
                if let Some(value) = headers.get(&name) {
                    range.insert(name, value.clone());
                }
            }
        }
        for attempt in 0..=1 {
            let (version, source) = self.snapshot();
            let fetched = async {
                let url = self.resource_url(id, version, &source).await?;
                let response = source.fetch(url, method.clone(), &range).await?;
                if response.status().is_success()
                    || response.status() == StatusCode::RANGE_NOT_SATISFIABLE
                {
                    Ok(response)
                } else {
                    Err(response.status())
                }
            }
            .await;
            let stale = self.snapshot().0 != version;
            if attempt == 0
                && (stale
                    || matches!(
                        fetched,
                        Err(StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
                    ) && self.refresh(version).await)
            {
                continue;
            }
            let response = fetched?;
            let is_manifest = playlist
                || (self.mode == Mode::Hls
                    && response
                        .headers()
                        .get(header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .is_some_and(|v| v.to_ascii_lowercase().contains("mpegurl")));
            if is_manifest && response.status().is_success() {
                let mut result = empty(StatusCode::OK);
                result.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static(PLAYLIST_TYPE),
                );
                if method == Method::GET {
                    let text = match self.playlist(id, version, response).await {
                        Ok(text) => text,
                        Err(_) if attempt == 0 && self.snapshot().0 != version => continue,
                        Err(status) => return Err(status),
                    };
                    result
                        .headers_mut()
                        .insert(header::CONTENT_LENGTH, text.len().into());
                    *result.body_mut() = full(text);
                }
                return Ok(result);
            }
            let mut result = empty(response.status());
            let output = result.headers_mut();
            for name in [
                header::CONTENT_TYPE,
                header::CONTENT_LENGTH,
                header::CONTENT_RANGE,
                header::ACCEPT_RANGES,
                header::ETAG,
                header::LAST_MODIFIED,
                header::CONTENT_ENCODING,
            ] {
                if let Some(value) = response.headers().get(&name) {
                    output.insert(name, value.clone());
                }
            }
            if output.contains_key(header::CONTENT_RANGE) {
                output
                    .entry(header::ACCEPT_RANGES)
                    .or_insert(HeaderValue::from_static("bytes"));
            }
            if let Some(mime) = &source.mime_type {
                output.entry(header::CONTENT_TYPE).or_insert(mime.clone());
            }
            if method == Method::GET {
                *result.body_mut() = stream_body(response, self.closed.subscribe());
            }
            return Ok(result);
        }
        Err(BAD_GATEWAY)
    }
}

fn full(bytes: impl Into<Bytes>) -> Body {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed_unsync()
}

fn empty(status: StatusCode) -> Response<Body> {
    let mut response = Response::new(full(Bytes::new()));
    *response.status_mut() = status;
    response
}

fn allowed_origin(origin: &HeaderValue) -> bool {
    let Ok(raw) = origin.to_str() else {
        return false;
    };
    if matches!(
        raw,
        "tauri://localhost"
            | "http://tauri.localhost"
            | "https://tauri.localhost"
            | "null"
            | "file://"
    ) {
        return true;
    }
    if ["http://localhost:", "http://127.0.0.1:"]
        .iter()
        .any(|prefix| {
            raw.strip_prefix(prefix).is_some_and(|port| {
                port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok_and(|p| p > 0)
            })
        })
    {
        return true;
    }
    #[cfg(debug_assertions)]
    if let Ok(url) = Url::parse(raw) {
        if url.scheme() == "http"
            && url.origin().ascii_serialization() == raw
            && matches!(url.host(), Some(url::Host::Ipv4(ip)) if ip.is_private() || ip.is_loopback())
        {
            return true;
        }
    }
    false
}

#[derive(Clone, Default)]
pub(crate) struct Sessions(Arc<Mutex<VecDeque<Arc<Session>>>>);

impl Sessions {
    fn get(&self, token: &str) -> Option<Arc<Session>> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .find(|s| s.token == token)
            .cloned()
    }
    fn insert(&self, session: Arc<Session>) {
        let mut active = self.0.lock().unwrap();
        if active.len() >= MAX_SESSIONS {
            if let Some(old) = active.pop_front() {
                old.close();
            }
        }
        active.push_back(session);
    }
    fn close(&self, token: &str) {
        self.0.lock().unwrap().retain(|s| {
            if s.token == token {
                s.close();
                false
            } else {
                true
            }
        });
    }
    pub(crate) fn close_all(&self) {
        for session in self.0.lock().unwrap().drain(..) {
            session.close();
        }
    }

    async fn handle(&self, req: Request<Incoming>, port: u16) -> Response<Body> {
        let (head, body) = req.into_parts();
        if let Some(id) = head.uri.path().strip_prefix("/pdf-upload/") {
            let Some(origin) = head.headers.get(header::ORIGIN) else {
                return empty(StatusCode::FORBIDDEN);
            };
            if !allowed_origin(origin)
                || head.headers.get_all(header::ORIGIN).iter().count() != 1
                || head
                    .headers
                    .get(header::HOST)
                    .is_none_or(|host| host != format!("127.0.0.1:{port}").as_str())
            {
                return empty(StatusCode::FORBIDDEN);
            }
            let mut response = match head.method {
                Method::OPTIONS => empty(StatusCode::NO_CONTENT),
                Method::POST => {
                    if crate::resource_upload::stream_pdf(id, body).await.is_ok() {
                        empty(StatusCode::NO_CONTENT)
                    } else {
                        empty(StatusCode::BAD_REQUEST)
                    }
                }
                _ => empty(StatusCode::METHOD_NOT_ALLOWED),
            };
            let headers = response.headers_mut();
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("POST"),
            );
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("Content-Type"),
            );
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return response;
        }
        let Some((token, path)) = head
            .uri
            .path()
            .strip_prefix("/video-stream/")
            .and_then(|s| s.split_once('/'))
        else {
            return empty(NOT_FOUND);
        };
        let Some(session) = self.get(token) else {
            return empty(NOT_FOUND);
        };
        let Some((id, playlist)) = session.route(path) else {
            return empty(NOT_FOUND);
        };
        if head
            .headers
            .get(header::HOST)
            .is_none_or(|host| host != format!("127.0.0.1:{port}").as_str())
        {
            return empty(StatusCode::FORBIDDEN);
        }
        let origin = head.headers.get(header::ORIGIN);
        if origin.is_some_and(|value| !allowed_origin(value))
            || head.headers.get_all(header::ORIGIN).iter().count() > 1
        {
            let mut denied = empty(StatusCode::FORBIDDEN);
            denied
                .headers_mut()
                .insert(header::VARY, HeaderValue::from_static("Origin"));
            return denied;
        }
        let mut response = match head.method {
            Method::OPTIONS => empty(StatusCode::NO_CONTENT),
            Method::GET | Method::HEAD => tokio::select! {
                biased;
                _=cancelled(session.closed.subscribe())=>empty(NOT_FOUND),
                result=session.serve(id,playlist,head.method,&head.headers)=>result.unwrap_or_else(empty)
            },
            _ => empty(StatusCode::METHOD_NOT_ALLOWED),
        };
        let headers = response.headers_mut();
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        headers.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        headers.insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        );
        if let Some(origin) = origin {
            headers.insert(header::VARY, HeaderValue::from_static("Origin"));
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, HEAD, OPTIONS"),
            );
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("Range, If-Range"),
            );
            headers.insert(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                HeaderValue::from_static("Content-Length, Content-Range, Accept-Ranges"),
            );
        }
        response
    }
}

struct Listener {
    port: u16,
    task: JoinHandle<()>,
}
impl Drop for Listener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Listener {
    async fn start(sessions: Sessions) -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        let task = tokio::spawn(async move {
            let slots = Arc::new(tokio::sync::Semaphore::new(64));
            loop {
                let Ok(slot) = slots.clone().acquire_owned().await else {
                    break;
                };
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let sessions = sessions.clone();
                tokio::spawn(async move {
                    let _slot = slot;
                    let _ = socket.set_nodelay(true);
                    let service = service_fn(move |req| {
                        let sessions = sessions.clone();
                        async move { Ok::<_, Infallible>(sessions.handle(req, port).await) }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .await;
                });
            }
        });
        Ok(Self { port, task })
    }
    async fn healthy(&self) -> bool {
        !self.task.is_finished()
            && matches!(
                timeout(
                    Duration::from_secs(1),
                    TcpStream::connect((Ipv4Addr::LOCALHOST, self.port))
                )
                .await,
                Ok(Ok(_))
            )
    }
}

#[derive(Default)]
pub(crate) struct MediaStreamManager {
    listener: AsyncMutex<Option<Listener>>,
    pub(crate) sessions: Sessions,
}

impl MediaStreamManager {
    pub(crate) async fn port(&self) -> Result<u16, String> {
        let mut listener = self.listener.lock().await;
        if let Some(server) = listener.as_ref() {
            if !server.healthy().await {
                *listener = None;
                self.sessions.close_all();
            }
        }
        if listener.is_none() {
            *listener = Some(
                Listener::start(self.sessions.clone())
                    .await
                    .map_err(|_| "MEDIA_STREAM_LISTENER")?,
            );
        }
        let port = listener.as_ref().unwrap().port;
        Ok(port)
    }

    async fn healthy(&self, token: &str) -> bool {
        let mut listener = self.listener.lock().await;
        if self.sessions.get(token).is_none() {
            return false;
        }
        if let Some(server) = listener.as_ref() {
            if server.healthy().await {
                return self.sessions.get(token).is_some();
            }
        }
        *listener = None;
        self.sessions.close_all();
        false
    }

    async fn open(
        &self,
        input: Open,
        notify: Refresh,
        owner: Option<(&str, &str)>,
    ) -> Result<Opened, String> {
        let source = Source::parse(input.source).map_err(|_| "MEDIA_STREAM_INVALID")?;
        let port = self.port().await?;
        let mut bytes = [0u8; 32];
        SystemRandom::new()
            .fill(&mut bytes)
            .map_err(|_| "MEDIA_STREAM_RANDOM")?;
        let token = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let session = Arc::new(Session {
            token: token.clone(),
            mode: input.kind,
            notify: input.refreshable.then_some(notify),
            playback: Mutex::new(Playback {
                source: Arc::new(source),
                version: 0,
                catalog: hls::Catalog::default(),
                pending: None,
                last_refresh: None,
            }),
            reload: AsyncMutex::new(()),
            closed: watch::channel(false).0,
        });
        if let Some((host, database)) = owner {
            plugin_transport::with_database(host, database, || {
                self.sessions.insert(session);
                Ok(())
            })?;
        } else {
            self.sessions.insert(session);
        }
        let endpoint = match input.kind {
            Mode::Hls => "master.m3u8",
            Mode::Stream => "media",
        };
        Ok(Opened {
            url: format!("http://127.0.0.1:{port}/video-stream/{token}/{endpoint}"),
            session_id: token,
            mode: input.kind,
        })
    }

    fn resolve(&self, payload: Resolution) {
        if let Some(session) = self.sessions.get(&payload.session_id) {
            let next = payload
                .source
                .filter(|_| payload.ok)
                .and_then(|input| Source::parse(input).ok());
            session.resolve(&payload.request_id, next);
        }
    }
}

impl Drop for MediaStreamManager {
    fn drop(&mut self) {
        self.sessions.close_all()
    }
}

#[tauri::command]
pub async fn media_stream_open(
    app: AppHandle,
    window: WebviewWindow,
    manager: State<'_, MediaStreamManager>,
    context: Context,
    payload: Open,
) -> Result<Opened, String> {
    plugin_transport::window_allowed(&window)?;
    let scope = context.scope();
    let host = plugin_transport::host_token(&scope.expected_database_name)?;
    {
        let db = crate::database::open_active_database(&app)?;
        crate::library_resources::check_write_scope(&db, db.database_name(), Some(&scope))?;
    }
    manager
        .open(
            payload,
            Arc::new(move |request| {
                app.emit_to("main", "media_stream_refresh_requested", request)
                    .is_ok()
            }),
            Some((&host, &scope.expected_database_name)),
        )
        .await
}

#[tauri::command]
pub fn media_stream_close(
    window: WebviewWindow,
    manager: State<'_, MediaStreamManager>,
    session_id: String,
) -> Result<(), String> {
    plugin_transport::window_allowed(&window)?;
    manager.sessions.close(&session_id);
    Ok(())
}

#[tauri::command]
pub fn media_stream_resolve_refresh(
    window: WebviewWindow,
    manager: State<'_, MediaStreamManager>,
    payload: Resolution,
) -> Result<(), String> {
    plugin_transport::window_allowed(&window)?;
    manager.resolve(payload);
    Ok(())
}

#[tauri::command]
pub async fn media_stream_health(
    window: WebviewWindow,
    manager: State<'_, MediaStreamManager>,
    session_id: String,
) -> Result<bool, String> {
    plugin_transport::window_allowed(&window)?;
    Ok(manager.healthy(&session_id).await)
}

#[cfg(test)]
mod tests;
