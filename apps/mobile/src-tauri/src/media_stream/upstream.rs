use super::{cancelled, Body, ProxyResult, SourceInput, BAD_GATEWAY, READ_TIMEOUT};
use crate::media_network;
use futures_util::{stream, StreamExt};
use http_body_util::{BodyExt, StreamBody};
use hyper::{
    body::Frame,
    header::{self, HeaderMap, HeaderName, HeaderValue},
    Method, StatusCode,
};
use std::{
    io,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::{mpsc, watch},
    time::timeout,
};
use url::Url;

pub(super) fn http_url(mut url: Url) -> ProxyResult<Url> {
    if !media_network::allowed_url(&url) {
        return Err(BAD_GATEWAY);
    }
    url.set_fragment(None);
    Ok(url)
}

pub(super) struct Source {
    pub(super) url: Url,
    headers: HeaderMap,
    pub(super) mime_type: Option<HeaderValue>,
    expires_at: Option<u64>,
}

impl Source {
    pub(super) fn parse(input: SourceInput) -> ProxyResult<Self> {
        let url = http_url(Url::parse(&input.url).map_err(|_| BAD_GATEWAY)?)?;
        let mut headers = HeaderMap::new();
        let mut size = 0;
        for (key, value) in input.headers {
            size += key.len() + value.len();
            if size > 64 * 1024 || headers.len() >= 128 {
                return Err(BAD_GATEWAY);
            }
            let name = HeaderName::from_bytes(key.as_bytes()).map_err(|_| BAD_GATEWAY)?;
            if matches!(
                name.as_str(),
                "host"
                    | "connection"
                    | "keep-alive"
                    | "proxy-connection"
                    | "proxy-authorization"
                    | "proxy-authenticate"
                    | "te"
                    | "trailer"
                    | "transfer-encoding"
                    | "upgrade"
                    | "content-length"
                    | "accept-encoding"
                    | "range"
                    | "if-range"
            ) {
                continue;
            }
            let mut value = HeaderValue::from_str(&value).map_err(|_| BAD_GATEWAY)?;
            value.set_sensitive(true);
            headers.insert(name, value);
        }
        let mime_type = input
            .mime_type
            .as_deref()
            .map(HeaderValue::from_str)
            .transpose()
            .map_err(|_| BAD_GATEWAY)?;
        Ok(Self {
            url,
            headers,
            mime_type,
            expires_at: input.expires_at,
        })
    }

    pub(super) fn expiring(&self) -> bool {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        self.expires_at
            .is_some_and(|at| u128::from(at) <= now + 15_000)
    }

    pub(super) async fn fetch(
        &self,
        mut url: Url,
        method: Method,
        range: &HeaderMap,
    ) -> ProxyResult<reqwest::Response> {
        for _ in 0..=5 {
            let client = media_network::client(&url).await.map_err(|_| BAD_GATEWAY)?;
            // 子清单和每一次跳转都与原始播放源比较，第三方 CDN 只得到播放器的范围头。
            let mut request = client.request(method.clone(), url.clone());
            if url.origin() == self.url.origin() {
                request = request.headers(self.headers.clone())
            }
            let response = timeout(
                READ_TIMEOUT,
                request
                    .headers(range.clone())
                    .header(header::ACCEPT_ENCODING, "identity")
                    .send(),
            )
            .await
            .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
            .map_err(|_| BAD_GATEWAY)?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(response);
            }
            let location = response
                .headers()
                .get(header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .ok_or(BAD_GATEWAY)?;
            let next = http_url(url.join(location).map_err(|_| BAD_GATEWAY)?)?;
            if url.scheme() == "https" && next.scheme() != "https" {
                return Err(BAD_GATEWAY);
            }
            url = next;
        }
        Err(BAD_GATEWAY)
    }
}

// 单块缓冲让慢速播放器对上游施加背压，会话关闭时即使下游停读也能释放连接。
pub(super) fn stream_body(response: reqwest::Response, closed: watch::Receiver<bool>) -> Body {
    let (tx, rx) = mpsc::channel(1);
    tokio::spawn(async move {
        let pump = async {
            let mut chunks = response.bytes_stream();
            loop {
                let item = match timeout(READ_TIMEOUT, chunks.next()).await {
                    Ok(Some(Ok(bytes))) => Ok(Frame::data(bytes)),
                    Ok(None) => break,
                    _ => Err(io::Error::other("media stream interrupted")),
                };
                let failed = item.is_err();
                if tx.send(item).await.is_err() || failed {
                    break;
                }
            }
        };
        tokio::select! {_=cancelled(closed)=>{},_=tx.closed()=>{},_=pump=>{}}
    });
    StreamBody::new(stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    }))
    .boxed_unsync()
}
