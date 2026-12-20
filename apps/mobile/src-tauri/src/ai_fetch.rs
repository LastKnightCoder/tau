use crate::network_address::is_blocked_ip;
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

use base64::Engine;
use futures_util::StreamExt;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use url::Url;

const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const MIN_TIMEOUT_MS: u64 = 1_000;
const MAX_TIMEOUT_MS: u64 = 60_000;
const DEFAULT_TEXT_MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_ALLOWED_BYTES: usize = 10 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiHttpFetchRequest {
    pub url: String,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub max_bytes: Option<usize>,
    /// "text"（默认，供 http_fetch）或 "base64"（供 read_image 读取二进制图片）
    #[serde(default)]
    pub response_mode: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiHttpFetchResponse {
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_base64: Option<String>,
    pub byte_length: usize,
    pub truncated: bool,
    pub elapsed_ms: u64,
    pub final_url: String,
}

pub(crate) fn validate_target_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "INVALID_URL: 无效的 URL 格式".to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("INVALID_URL: 仅支持 http:// 与 https:// 协议".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("INVALID_URL: 不允许在 URL 中携带凭据".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "INVALID_URL: URL 缺少主机名".to_string())?;
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if lower.is_empty()
        || lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower.ends_with(".lan")
        || lower.ends_with(".home.arpa")
    {
        return Err(format!("BLOCKED_HOST: 禁止访问本机或内网地址 ({host})"));
    }
    let unbracketed = lower.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = unbracketed.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err(format!("BLOCKED_HOST: 禁止访问本机或内网 IP ({host})"));
        }
    }
    Ok(url)
}

async fn resolve_safe_addrs(url: &Url) -> Result<(String, Vec<SocketAddr>), String> {
    let host = url
        .host_str()
        .ok_or_else(|| "INVALID_URL: URL 缺少主机名".to_string())?
        .to_string();
    let port = url
        .port_or_known_default()
        .ok_or_else(|| "INVALID_URL: 无法确定端口".to_string())?;
    let unbracketed = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = unbracketed.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err(format!("BLOCKED_HOST: 禁止访问本机或内网 IP ({host})"));
        }
        return Ok((unbracketed.to_string(), vec![SocketAddr::new(ip, port)]));
    }
    let resolved: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
        .await
        .map_err(|e| format!("NETWORK_ERROR: 域名解析失败 ({host}): {e}"))?
        .collect();
    if resolved.is_empty() {
        return Err(format!("NETWORK_ERROR: 域名未解析到可用地址 ({host})"));
    }
    for addr in &resolved {
        if is_blocked_ip(addr.ip()) {
            return Err(format!(
                "BLOCKED_HOST: 域名 {host} 解析到受保护内网地址，已拦截"
            ));
        }
    }
    Ok((host, resolved))
}

fn parse_method(raw: Option<&str>) -> Result<reqwest::Method, String> {
    let upper = raw.unwrap_or("GET").trim().to_ascii_uppercase();
    match upper.as_str() {
        "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS" => {
            reqwest::Method::from_bytes(upper.as_bytes())
                .map_err(|_| "INVALID_METHOD: 不支持的 HTTP 方法".to_string())
        }
        _ => Err(format!("INVALID_METHOD: 不支持的 HTTP 方法 ({upper})")),
    }
}

fn follow_redirect(
    status: u16,
    from: &Url,
    to: &Url,
    method: &mut Method,
    headers: &mut Vec<(String, String)>,
    body: &mut Option<String>,
) -> Result<(), String> {
    if from.scheme() == "https" && to.scheme() == "http" {
        return Err("BLOCKED_REDIRECT: 禁止重定向到不安全的 HTTP 地址".into());
    }
    if (matches!(status, 301 | 302) && *method == Method::POST)
        || (status == 303 && !matches!(*method, Method::GET | Method::HEAD))
    {
        *method = Method::GET;
        *body = None;
        headers.retain(|(key, _)| {
            let name = key.to_ascii_lowercase();
            !name.starts_with("content-")
                && !matches!(name.as_str(), "transfer-encoding" | "expect" | "trailer")
        });
    }
    if from.origin() != to.origin() {
        if !matches!(*method, Method::GET | Method::HEAD) || body.is_some() {
            return Err("BLOCKED_REDIRECT: 禁止跨源转发写请求或请求体".into());
        }
        // 自定义头也可能携带凭据，后续即使跳回原站也不恢复。
        headers.clear();
    }
    Ok(())
}

#[tauri::command]
pub async fn ai_http_fetch(request: AiHttpFetchRequest) -> Result<AiHttpFetchResponse, String> {
    let initial_url = validate_target_url(&request.url)?;
    let initial_method = parse_method(request.method.as_deref())?;
    let timeout_ms = request
        .timeout_ms
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    let binary_mode = request.response_mode.as_deref() == Some("base64");
    let max_bytes = request
        .max_bytes
        .unwrap_or(if binary_mode {
            MAX_ALLOWED_BYTES
        } else {
            DEFAULT_TEXT_MAX_BYTES
        })
        .clamp(1024, MAX_ALLOWED_BYTES);
    let started = Instant::now();

    let work = async {
        let mut current_url = initial_url;
        let mut current_method = initial_method;
        let mut current_body = request
            .body
            .filter(|_| !matches!(current_method, Method::GET | Method::HEAD));
        let mut current_headers = request.headers;

        for hop in 0..=MAX_REDIRECTS {
            let (host, addrs) = resolve_safe_addrs(&current_url).await?;
            let client = reqwest::Client::builder()
                .user_agent(concat!("Tau-Mobile/", env!("CARGO_PKG_VERSION")))
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_millis(timeout_ms.min(20_000)))
                .resolve_to_addrs(&host, &addrs)
                .build()
                .map_err(|e| format!("NETWORK_ERROR: 创建网络客户端失败: {e}"))?;

            let mut builder = client.request(current_method.clone(), current_url.clone());
            for (name, value) in &current_headers {
                builder = builder.header(name.as_str(), value.as_str());
            }
            if let Some(body) = &current_body {
                builder = builder.body(body.clone());
            }

            let response = builder
                .send()
                .await
                .map_err(|e| format!("NETWORK_ERROR: 请求失败: {e}"))?;

            let status = response.status();
            if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
                if hop == MAX_REDIRECTS {
                    return Err("TOO_MANY_REDIRECTS: 重定向次数超过上限".to_string());
                }
                let location = response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| "NETWORK_ERROR: 重定向缺少 Location 头".to_string())?;
                let next_url = current_url
                    .join(location)
                    .map_err(|_| "INVALID_URL: 重定向目标 URL 无效".to_string())?;
                let next_url = validate_target_url(next_url.as_str())?;
                follow_redirect(
                    status.as_u16(),
                    &current_url,
                    &next_url,
                    &mut current_method,
                    &mut current_headers,
                    &mut current_body,
                )?;
                current_url = next_url;
                continue;
            }

            let headers: Vec<(String, String)> = response
                .headers()
                .iter()
                .map(|(k, v)| (k.as_str().to_string(), v.to_str().unwrap_or("").to_string()))
                .collect();
            let status_code = status.as_u16();
            let status_text = status.canonical_reason().unwrap_or("").to_string();

            if binary_mode {
                if let Some(len) = response.content_length() {
                    if (len as usize) > max_bytes {
                        return Err(format!(
                            "RESPONSE_TOO_LARGE: 响应体积超过上限 ({} bytes)",
                            max_bytes
                        ));
                    }
                }
            }

            let mut buf = Vec::new();
            let mut truncated = false;
            let mut stream = response.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let bytes = chunk.map_err(|e| format!("NETWORK_ERROR: 读取响应失败: {e}"))?;
                if buf.len() + bytes.len() > max_bytes {
                    if binary_mode {
                        return Err(format!(
                            "RESPONSE_TOO_LARGE: 响应体积超过上限 ({} bytes)",
                            max_bytes
                        ));
                    }
                    let remain = max_bytes.saturating_sub(buf.len());
                    buf.extend_from_slice(&bytes[..remain]);
                    truncated = true;
                    break;
                }
                buf.extend_from_slice(&bytes);
            }

            let byte_length = buf.len();
            let (body, body_base64) = if binary_mode {
                (
                    String::new(),
                    Some(base64::engine::general_purpose::STANDARD.encode(&buf)),
                )
            } else {
                (String::from_utf8_lossy(&buf).into_owned(), None)
            };

            return Ok(AiHttpFetchResponse {
                status: status_code,
                status_text,
                headers,
                body,
                body_base64,
                byte_length,
                truncated,
                elapsed_ms: started.elapsed().as_millis() as u64,
                final_url: current_url.to_string(),
            });
        }
        Err("TOO_MANY_REDIRECTS: 重定向次数超过上限".to_string())
    };

    tokio::time::timeout(Duration::from_millis(timeout_ms), work)
        .await
        .map_err(|_| format!("TIMEOUT: 请求超过 {} ms 未响应", timeout_ms))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_local_private_and_non_http_urls() {
        for bad in [
            "http://127.0.0.1:8080/health",
            "http://localhost:3000/api",
            "http://sub.localhost/test",
            "http://printer.local/status",
            "http://metadata.internal/latest",
            "http://10.0.0.1/admin",
            "http://172.16.5.2/api",
            "http://192.168.1.1/router",
            "http://169.254.169.254/latest/meta-data",
            "http://100.64.0.1/cgnat",
            "http://[::1]:8080/",
            "http://[::ffff:127.0.0.1]/",
            "http://[fe80::1]/",
            "http://[fd00::1]/",
            "file:///etc/passwd",
            "ftp://example.com/a.txt",
            "https://user:pass@example.com/",
        ] {
            assert!(
                validate_target_url(bad).is_err(),
                "expected URL to be blocked: {bad}"
            );
        }
    }

    #[test]
    fn allows_public_http_and_https_urls() {
        for good in [
            "https://api.github.com/repos/tau/editor/releases/latest",
            "https://93.184.216.34/index.html",
            "http://example.com/ping",
        ] {
            assert!(
                validate_target_url(good).is_ok(),
                "expected URL to be allowed: {good}"
            );
        }
    }

    #[test]
    fn redirect_preserves_only_same_origin_writes_and_never_downgrades() {
        let from = Url::parse("https://example.com/a").unwrap();
        let same = Url::parse("https://example.com:443/b").unwrap();
        let other = Url::parse("https://example.com:8443/b").unwrap();
        let http = Url::parse("http://example.com/b").unwrap();
        for status in [301, 302, 307, 308] {
            let mut method = Method::PUT;
            let mut body = Some("payload".to_owned());
            let mut headers = vec![("X-Api-Key".to_owned(), "test".to_owned())];
            follow_redirect(status, &from, &same, &mut method, &mut headers, &mut body).unwrap();
            assert_eq!(method, Method::PUT);
            assert_eq!(body.as_deref(), Some("payload"));
            assert!(
                follow_redirect(status, &same, &other, &mut method, &mut headers, &mut body)
                    .is_err()
            );
        }
        for (status, mut method) in [
            (301, Method::POST),
            (302, Method::POST),
            (303, Method::PATCH),
        ] {
            let mut body = Some("payload".to_owned());
            let mut headers = vec![
                ("X-Api-Key".to_owned(), "test".to_owned()),
                ("Content-Type".to_owned(), "text/plain".to_owned()),
            ];
            follow_redirect(status, &from, &same, &mut method, &mut headers, &mut body).unwrap();
            assert_eq!(method, Method::GET);
            assert!(body.is_none());
            assert_eq!(headers, [("X-Api-Key".to_owned(), "test".to_owned())]);
            follow_redirect(307, &same, &other, &mut method, &mut headers, &mut body).unwrap();
            assert!(headers.is_empty());
            assert!(
                follow_redirect(302, &other, &http, &mut method, &mut headers, &mut body).is_err()
            );
        }
    }
}
