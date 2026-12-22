use super::*;
use futures_util::stream;
use http_body_util::StreamBody;
use hyper::body::Frame;
use reqwest::Client;
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::mpsc;

// 两个独立随机端口，真实 HTTP 请求经过相同的 hyper / reqwest 链路。
struct Upstream {
    root: String,
    task: JoinHandle<()>,
}
impl Drop for Upstream {
    fn drop(&mut self) {
        self.task.abort()
    }
}
impl Upstream {
    async fn serve(
        handler: impl Fn(Request<Incoming>) -> Response<Body> + Send + Sync + 'static,
    ) -> Self {
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let root = format!(
            "http://media-transport.test:{}",
            socket.local_addr().unwrap().port()
        );
        let handler = Arc::new(handler);
        let task = tokio::spawn(async move {
            while let Ok((client, _)) = socket.accept().await {
                let handler = handler.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |req| {
                        std::future::ready(Ok::<_, Infallible>(handler(req)))
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(client), service)
                        .await;
                });
            }
        });
        Self { root, task }
    }
}

fn client() -> Client {
    Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(4))
        .build()
        .unwrap()
}

fn source(server: &Upstream, mode: Mode) -> Open {
    serde_json::from_value(json!({
        "url":format!("{}/root",server.root),"kind":mode,
        "headers":{"Cookie":"fixture=old","Referer":"https://example.org/","X-Private":"example","Authorization":"fixture"},
        "refreshable":true
    })).unwrap()
}
fn callback() -> (Refresh, mpsc::UnboundedReceiver<RefreshRequest>) {
    let (tx, rx) = mpsc::unbounded_channel();
    (Arc::new(move |req| tx.send(req).is_ok()), rx)
}
fn resolve(manager: &MediaStreamManager, event: RefreshRequest, url: &str) {
    manager.resolve(
        serde_json::from_value(json!({
            "sessionId":event.session_id,"requestId":event.request_id,"ok":true,
            "url":url,"headers":{"Cookie":"fixture=new","Referer":"https://example.org/"}
        }))
        .unwrap(),
    );
}
fn item(parent: &str, playlist: &str) -> String {
    let relative = playlist
        .lines()
        .find(|line| !line.starts_with('#'))
        .unwrap();
    assert!(relative.starts_with("/video-stream/"));
    Url::parse(parent).unwrap().join(relative).unwrap().into()
}

#[tokio::test]
async fn hls_refresh_reloads_parents_and_keeps_issued_segment_url() {
    let server = Upstream::serve(|req| {
        let fresh = req.uri().path().starts_with("/new");
        let expected = if fresh { "fixture=new" } else { "fixture=old" };
        if req.headers().get("cookie").unwrap() != expected
            || req.headers().get("referer").unwrap() != "https://example.org/"
        {
            return empty(StatusCode::BAD_REQUEST);
        }
        let text = match req.uri().path() {
            "/root" => "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800\nvariant.m3u8?sig=old",
            "/new/root" => "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800\nvariant.m3u8?sig=fresh",
            "/variant.m3u8" => "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:12\nclip.ts?sig=old",
            "/new/variant.m3u8" => "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:12\nclip.ts?sig=fresh",
            "/clip.ts" => return empty(StatusCode::UNAUTHORIZED),
            "/new/clip.ts" if req.uri().query() == Some("sig=fresh") => "segment",
            _ => return empty(NOT_FOUND),
        };
        Response::new(full(text))
    })
    .await;
    let manager = MediaStreamManager::default();
    let (notify, mut requests) = callback();
    let opened = manager
        .open(source(&server, Mode::Hls), notify, None)
        .await
        .unwrap();
    let url = &opened.url;
    let client = client();
    let denied = client
        .get(url)
        .header("Origin", "http://localhost:3000.evil.test")
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 403);
    assert!(!denied
        .headers()
        .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
    for origin in [
        "http://localhost:2420",
        "http://127.0.0.1:3030",
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "file://",
        "null",
    ] {
        let response = client
            .request(Method::OPTIONS, url)
            .header("Origin", origin)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 204);
        assert_eq!(response.headers()["access-control-allow-origin"], origin);
        assert_eq!(
            response.headers()["access-control-allow-headers"],
            "Range, If-Range"
        );
        assert_eq!(response.headers()["vary"], "Origin");
    }
    let master = client.get(url).send().await.unwrap().text().await.unwrap();
    assert!(!master.contains("sig="));
    let child = item(url, &master);
    assert!(child.ends_with(".m3u8"));
    let body = client
        .get(&child)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let segment = item(&child, &body);
    let play = || async {
        client
            .get(&segment)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap()
    };
    let refresh = async {
        let event = timeout(Duration::from_secs(2), requests.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.session_id, opened.session_id);
        resolve(&manager, event, &format!("{}/new/root", server.root));
    };
    let (a, b, ()) = tokio::join!(play(), play(), refresh);
    assert_eq!(a, "segment");
    assert_eq!(b, "segment");
    assert!(requests.try_recv().is_err());
    manager.sessions.close(&opened.session_id);
    for path in [url, &child, &segment] {
        assert_eq!(client.get(path).send().await.unwrap().status(), 404);
        assert_eq!(
            client
                .request(Method::OPTIONS, path)
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
    }
}

#[tokio::test]
async fn progressive_range_delivers_first_bytes_before_upstream_finishes_and_close_cancels() {
    let (disconnected, mut closed) = mpsc::unbounded_channel();
    let server = Upstream::serve(move |req| {
        if req.method() == Method::HEAD {
            return Response::builder()
                .header("content-length", "100")
                .body(full(""))
                .unwrap();
        }
        if req.headers()["range"] != "bytes=3-8"
            || req.headers()["if-range"] != "\"rev\""
            || req.headers()["cookie"] != "fixture=old"
        {
            return empty(StatusCode::BAD_REQUEST);
        }
        let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, io::Error>>(1);
        tx.try_send(Ok(Frame::data(Bytes::from_static(b"abc"))))
            .unwrap();
        let disconnected = disconnected.clone();
        tokio::spawn(async move {
            tx.closed().await;
            let _ = disconnected.send(());
        });
        let body = StreamBody::new(stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|item| (item, rx))
        }))
        .boxed_unsync();
        Response::builder()
            .status(206)
            .header("content-length", "6")
            .header("content-range", "bytes 3-8/100")
            .header("accept-ranges", "bytes")
            .header("content-type", "audio/mp4")
            .body(body)
            .unwrap()
    })
    .await;
    let manager = MediaStreamManager::default();
    let opened = manager
        .open(source(&server, Mode::Stream), Arc::new(|_| false), None)
        .await
        .unwrap();
    let client = client();
    assert_eq!(
        client.head(&opened.url).send().await.unwrap().headers()["content-length"],
        "100"
    );
    let mut response = client
        .get(&opened.url)
        .header("Range", "bytes=3-8")
        .header("If-Range", "\"rev\"")
        .header("Origin", "tauri://localhost")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 206);
    assert_eq!(response.headers()["content-length"], "6");
    assert_eq!(response.headers()["content-range"], "bytes 3-8/100");
    assert_eq!(response.headers()["content-type"], "audio/mp4");
    assert_eq!(response.headers()["accept-ranges"], "bytes");
    assert_eq!(
        response.headers()["access-control-expose-headers"],
        "Content-Length, Content-Range, Accept-Ranges"
    );
    assert_eq!(response.chunk().await.unwrap().unwrap(), "abc");
    manager.sessions.close(&opened.session_id);
    timeout(Duration::from_secs(2), closed.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(client.get(&opened.url).send().await.unwrap().status(), 404);
}

#[tokio::test]
async fn cross_origin_redirect_strips_provider_credentials_and_preserves_range() {
    let cdn = Upstream::serve(|req| {
        for key in ["cookie", "authorization", "referer", "x-private"] {
            if req.headers().contains_key(key) {
                return empty(StatusCode::BAD_REQUEST);
            }
        }
        if req.headers()["range"] != "bytes=0-" {
            return empty(StatusCode::BAD_REQUEST);
        }
        Response::new(full("public bytes"))
    })
    .await;
    let destination = cdn.root.clone();
    let server = Upstream::serve(move |req| {
        if req.headers()["authorization"] != "fixture" {
            return empty(StatusCode::UNAUTHORIZED);
        }
        Response::builder()
            .status(302)
            .header("location", &destination)
            .body(full(""))
            .unwrap()
    })
    .await;
    let manager = MediaStreamManager::default();
    let opened = manager
        .open(source(&server, Mode::Stream), Arc::new(|_| false), None)
        .await
        .unwrap();
    let response = client()
        .get(&opened.url)
        .header("range", "bytes=0-")
        .send()
        .await
        .unwrap();
    assert_eq!(response.text().await.unwrap(), "public bytes");
}

#[tokio::test]
async fn proactive_refresh_coalesces_requests_and_ignores_late_replies() {
    let hits = Arc::new(AtomicUsize::new(0));
    let old = hits.clone();
    let server = Upstream::serve(move |req| {
        if req.uri().path() == "/root" {
            old.fetch_add(1, Ordering::SeqCst);
        }
        if req.uri().path() == "/updated" && req.headers()["cookie"] == "fixture=new" {
            Response::new(full("fresh"))
        } else {
            empty(StatusCode::FORBIDDEN)
        }
    })
    .await;
    let manager = MediaStreamManager::default();
    let (notify, mut requests) = callback();
    let mut input = source(&server, Mode::Stream);
    input.source.expires_at = Some(1);
    let opened = manager.open(input, notify, None).await.unwrap();
    let client = client();
    let request = || async {
        client
            .get(&opened.url)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap()
    };
    let refresh = async {
        let event = timeout(Duration::from_secs(2), requests.recv())
            .await
            .unwrap()
            .unwrap();
        resolve(&manager, event.clone(), &format!("{}/updated", server.root));
        resolve(&manager, event, &format!("{}/stale", server.root));
    };
    let (a, b, ()) = tokio::join!(request(), request(), refresh);
    assert_eq!((a.as_str(), b.as_str()), ("fresh", "fresh"));
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    assert!(requests.try_recv().is_err());
}

#[tokio::test]
async fn evict_and_recover_from_listener_loss() {
    let upstream = Upstream::serve(|_| Response::new(full("ok"))).await;
    let manager = MediaStreamManager::default();
    let open = || manager.open(source(&upstream, Mode::Stream), Arc::new(|_| false), None);
    let oldest = open().await.unwrap();
    for _ in 0..MAX_SESSIONS {
        open().await.unwrap();
    }
    assert_eq!(client().get(oldest.url).send().await.unwrap().status(), 404);
    let current = open().await.unwrap();
    assert!(manager.healthy(&current.session_id).await);
    manager.listener.lock().await.as_ref().unwrap().task.abort();
    tokio::task::yield_now().await;
    assert!(!manager.healthy(&current.session_id).await);
    let replaced = open().await.unwrap();
    assert!(manager.healthy(&replaced.session_id).await);
    assert_eq!(
        client()
            .get(replaced.url)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "ok"
    );
}

#[tokio::test]
async fn failed_refresh_keeps_http_status_and_close_unblocks_pending_waiters() {
    let server = Upstream::serve(|_| empty(StatusCode::FORBIDDEN)).await;
    let manager = MediaStreamManager::default();
    let client = client();
    let (notify, mut requests) = callback();
    let opened = manager
        .open(source(&server, Mode::Stream), notify.clone(), None)
        .await
        .unwrap();
    let respond = async {
        let event = timeout(Duration::from_secs(2), requests.recv())
            .await
            .unwrap()
            .unwrap();
        manager.resolve(
            serde_json::from_value(
                json!({"sessionId":event.session_id,"requestId":event.request_id,"ok":false}),
            )
            .unwrap(),
        );
    };
    let (response, ()) = tokio::join!(client.get(&opened.url).send(), respond);
    assert_eq!(response.unwrap().status(), 403);
    assert_eq!(client.get(&opened.url).send().await.unwrap().status(), 403);
    assert!(requests.try_recv().is_err());
    let second = manager
        .open(source(&server, Mode::Stream), notify, None)
        .await
        .unwrap();
    let close = async {
        let event = timeout(Duration::from_secs(2), requests.recv())
            .await
            .unwrap()
            .unwrap();
        manager.sessions.close(&event.session_id);
    };
    let (response, ()) = tokio::join!(client.get(&second.url).send(), close);
    assert_eq!(response.unwrap().status(), 404);
}
