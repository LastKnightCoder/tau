// 移动端协作运行时：设备身份管理 + 协作服务器 REST 网关。
//
// 网络出口收口在 Rust 侧的原因：移动端所有网络访问均已统一在 Rust（reqwest + rustls），
// 且 WebView 的 fetch 受同源策略约束会被协作服务器拒绝；WebSocket 无同源限制，
// 实时通道（/ws、/events）仍由 WebView 直连。
//
// 身份按服务器地址隔离，明文存于应用数据目录 `.editor/collaboration/identity.json`
// （与项目既有 setting.json 的存储策略一致）。

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::AppHandle;

use crate::database::{capture, MainConnection};
use crate::setting::resolve_app_dir;

mod cache_adoption;
mod cache_discovery;
mod cache_drafts;
pub use cache_discovery::*;
pub use cache_drafts::*;
mod cache_recovery;
pub use cache_adoption::*;
mod cache_schema;
pub(crate) mod local_preparation;
pub use local_preparation::*;

#[cfg(test)]
pub(crate) fn read_cache_recovery(
    connection: &rusqlite::Connection,
    payload: CacheRecoveryRead,
) -> Result<Value, String> {
    cache_adoption::read(connection, payload)
}

#[cfg(test)]
pub(crate) fn read_local_preparation(
    main: &rusqlite::Connection,
    cache: &rusqlite::Connection,
    payload: LocalCachePreparationPayload,
    source: &str,
    recovery: bool,
) -> Result<Value, String> {
    let page = if recovery {
        local_preparation::recovery_page(cache, main, &payload)
    } else {
        local_preparation::read_page(cache, &payload, source)
    }?;
    serde_json::to_value(page).map_err(|error| error.to_string())
}

const IDENTITY_FILE: &str = "collaboration/identity.json";
const DEFAULT_NICKNAME: &str = "Tau 用户";
const NICKNAME_MAX_CHARS: usize = 40;
const REQUEST_TIMEOUT_SECS: u64 = 20;
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceIdentity {
    pub id: String,
    pub secret: String,
    pub nickname: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetIdentityPayload {
    pub server_url: String,
    pub nickname: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateNicknamePayload {
    pub server_url: String,
    pub nickname: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabRequestPayload {
    pub server_url: String,
    pub path: String,
    pub method: Option<String>,
    pub body: Option<Value>,
    pub document_version: Option<u8>,
}

#[derive(Debug, Deserialize)]
struct IdentityFile {
    identities: HashMap<String, DeviceIdentity>,
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
            .build()
            .expect("failed to build collaboration http client")
    })
}

/// 与 packages/collaboration/src/protocol.ts 的 normalizeServerUrl 对齐：
/// 强制 HTTPS（回环地址可用 HTTP），拒绝凭据、路径、查询与锚点。
pub(crate) fn normalize_server_url(value: &str) -> Result<String, String> {
    let parsed = url::Url::parse(value.trim())
        .map_err(|_| "COLLAB_INVALID_URL: 协作服务器地址无效".to_string())?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("COLLAB_INVALID_URL: 协作服务器地址不能包含凭据、查询参数或锚点".to_string());
    }
    let host = parsed.host_str().unwrap_or_default();
    let loopback = matches!(host, "localhost" | "127.0.0.1" | "::1");
    match parsed.scheme() {
        "https" => {}
        "http" if loopback => {}
        _ => {
            return Err(
                "COLLAB_INVALID_URL: 协作服务器必须使用 HTTPS，本机调试可使用 HTTP".to_string(),
            )
        }
    }
    if !matches!(parsed.path(), "" | "/") {
        return Err("COLLAB_INVALID_URL: 协作服务器地址不能包含路径".to_string());
    }
    Ok(parsed.origin().ascii_serialization())
}

fn validate_nickname(value: &str) -> Result<String, String> {
    let nickname = value.trim();
    let chars = nickname.chars().count();
    if chars == 0 || chars > NICKNAME_MAX_CHARS {
        return Err(format!(
            "COLLAB_INVALID_NICKNAME: 昵称需为 1-{NICKNAME_MAX_CHARS} 个字符"
        ));
    }
    Ok(nickname.to_string())
}

fn identity_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(resolve_app_dir(app)?.join(IDENTITY_FILE))
}

fn read_identities(app: &AppHandle) -> Result<HashMap<String, DeviceIdentity>, String> {
    let path = identity_path(app)?;
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("COLLAB_IDENTITY_READ_FAILED: 读取协作身份失败：{e}"))?;
    // 文件损坏时视为无身份，走重新注册，避免阻塞协作功能可用性
    Ok(serde_json::from_str::<IdentityFile>(&raw)
        .map(|file| file.identities)
        .unwrap_or_default())
}

/// 进程内身份缓存（按服务器 URL）。Tauri 异步命令并发执行，「读盘→无→注册→写盘」
/// 若无串行化，首次注册窗口内并发请求会向服务器注册两个设备（其一即作废）。
/// 全局单锁足够：注册每服务器只发生一次（之后缓存命中），低频且无重入，
/// 不值得按 URL 分锁；缓存命中也免去了每次请求读盘。
fn identity_cache() -> &'static tokio::sync::Mutex<HashMap<String, DeviceIdentity>> {
    static CACHE: OnceLock<tokio::sync::Mutex<HashMap<String, DeviceIdentity>>> = OnceLock::new();
    CACHE.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

fn write_identities(
    app: &AppHandle,
    identities: &HashMap<String, DeviceIdentity>,
) -> Result<(), String> {
    let path = identity_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("COLLAB_IDENTITY_WRITE_FAILED: 创建协作目录失败：{e}"))?;
    }
    let payload = serde_json::to_string_pretty(&json!({ "identities": identities }))
        .map_err(|e| format!("COLLAB_IDENTITY_WRITE_FAILED: 序列化协作身份失败：{e}"))?;
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, payload)
        .map_err(|e| format!("COLLAB_IDENTITY_WRITE_FAILED: 写入协作身份失败：{e}"))?;
    fs::rename(&temporary, &path)
        .map_err(|e| format!("COLLAB_IDENTITY_WRITE_FAILED: 保存协作身份失败：{e}"))?;
    Ok(())
}

async fn send_json(
    server_url: &str,
    path: &str,
    method: &str,
    body: Option<&Value>,
    bearer: Option<&str>,
) -> Result<Value, String> {
    Ok(document_request(server_url, path, method, body, bearer, 2)
        .await?
        .0)
}

pub(crate) async fn document_request(
    server_url: &str,
    path: &str,
    method: &str,
    body: Option<&Value>,
    bearer: Option<&str>,
    version: u8,
) -> Result<(Value, Option<u64>), String> {
    if !matches!(version, 2 | 3) {
        return Err("COLLAB_CLIENT_UPGRADE_REQUIRED: 不支持的文档版本".into());
    }
    let url = format!("{server_url}{path}");
    let mut request = match method.to_ascii_uppercase().as_str() {
        "GET" => client().get(&url),
        "POST" => client().post(&url),
        "PATCH" => client().patch(&url),
        "DELETE" => client().delete(&url),
        other => return Err(format!("COLLAB_REQUEST_FAILED: 不支持的请求方法 {other}")),
    };
    request = request.header("x-tau-document-version", version.to_string());
    if let Some(token) = bearer {
        request = request.header("Authorization", format!("Bearer {token}"));
    }
    if let Some(payload) = body {
        request = request.json(payload);
    }
    let response = request.send().await.map_err(|error| {
        if error.is_timeout() {
            "COLLAB_TIMEOUT: 协作服务器响应超时，请检查网络后重试".to_string()
        } else {
            format!("COLLAB_NETWORK: 无法连接协作服务器：{error}")
        }
    })?;
    let status = response.status();
    let date = response
        .headers()
        .get(reqwest::header::DATE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| httpdate::parse_http_date(s).ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);
    let text = response
        .text()
        .await
        .map_err(|e| format!("COLLAB_REQUEST_FAILED: 读取协作服务器响应失败：{e}"))?;
    let parsed: Value = if text.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    };
    if !status.is_success() {
        let message = parsed
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("协作请求失败（HTTP {}）", status.as_u16()));
        let code = parsed
            .get("code")
            .and_then(Value::as_str)
            .map(|value| value.to_ascii_uppercase().replace('-', "_"))
            .unwrap_or_else(|| format!("HTTP_{}", status.as_u16()));
        return Err(format!("COLLAB_{code}: {message}"));
    }
    Ok((parsed, date))
}

/// 取（必要时注册）指定服务器的设备身份。同一服务器的并发请求经缓存锁串行化，
/// 注册只发生一次。
pub(crate) async fn ensure_identity(
    app: &AppHandle,
    server_url: &str,
    nickname: Option<&str>,
) -> Result<DeviceIdentity, String> {
    let url = normalize_server_url(server_url)?;
    let mut cache = identity_cache().lock().await;
    if let Some(identity) = cache.get(&url) {
        return Ok(identity.clone());
    }
    let mut stored = read_identities(app)?;
    if let Some(identity) = stored.get(&url) {
        let identity = identity.clone();
        cache.insert(url, identity.clone());
        return Ok(identity);
    }
    let nickname = match nickname.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => validate_nickname(value)?,
        None => DEFAULT_NICKNAME.to_string(),
    };
    let created: DeviceIdentity = serde_json::from_value(
        send_json(
            &url,
            "/v1/devices",
            "POST",
            Some(&json!({ "nickname": nickname })),
            None,
        )
        .await?,
    )
    .map_err(|e| format!("COLLAB_IDENTITY_INVALID: 服务器返回的设备身份无效：{e}"))?;
    stored.insert(url.clone(), created.clone());
    write_identities(app, &stored)?;
    cache.insert(url, created.clone());
    Ok(created)
}

/// 获取本机在指定服务器的协作身份（不存在则自动注册并落盘）。
#[tauri::command]
pub async fn collab_get_identity(
    app: AppHandle,
    payload: GetIdentityPayload,
) -> Result<DeviceIdentity, String> {
    ensure_identity(&app, &payload.server_url, payload.nickname.as_deref()).await
}

/// 修改昵称：先同步服务器，成功后再落盘并更新缓存，避免本地与远端不一致。
#[tauri::command]
pub async fn collab_update_nickname(
    app: AppHandle,
    payload: UpdateNicknamePayload,
) -> Result<DeviceIdentity, String> {
    let url = normalize_server_url(&payload.server_url)?;
    let nickname = validate_nickname(&payload.nickname)?;
    let identity = ensure_identity(&app, &url, None).await?;
    let bearer = format!("{}:{}", identity.id, identity.secret);
    send_json(
        &url,
        "/v1/devices/me",
        "PATCH",
        Some(&json!({ "nickname": nickname })),
        Some(&bearer),
    )
    .await?;
    let mut updated = identity;
    updated.nickname = nickname;
    let mut stored = read_identities(&app)?;
    stored.insert(url.clone(), updated.clone());
    write_identities(&app, &stored)?;
    identity_cache().lock().await.insert(url, updated.clone());
    Ok(updated)
}

/// 协作服务器 REST 网关：自动附带 Bearer 身份，统一错误码前缀 COLLAB_。
#[tauri::command]
pub async fn collab_request(
    app: AppHandle,
    payload: CollabRequestPayload,
) -> Result<Value, String> {
    let server_url = normalize_server_url(&payload.server_url)?;
    if !payload.path.starts_with("/v1/") {
        return Err("COLLAB_REQUEST_FAILED: 非法接口路径".to_string());
    }
    let bearer = if payload.path == "/v1/devices" {
        None
    } else {
        let identity = ensure_identity(&app, &server_url, None).await?;
        Some(format!("{}:{}", identity.id, identity.secret))
    };
    let method = payload.method.unwrap_or_else(|| "GET".to_string());
    let version = payload.document_version.unwrap_or(2);
    let (data, server_time) = document_request(
        &server_url,
        &payload.path,
        &method,
        payload.body.as_ref(),
        bearer.as_deref(),
        version,
    )
    .await?;
    if version == 3 {
        Ok(json!({"data":data,"serverTime":server_time}))
    } else {
        Ok(data)
    }
}

pub(crate) fn session_store(app: &AppHandle) -> Result<rusqlite::Connection, String> {
    let directory = resolve_app_dir(app)?.join("collaboration");
    fs::create_dir_all(&directory).map_err(|e| format!("COLLAB_CACHE_FAILED: {e}"))?;
    open_session_store(&directory)
}

fn recovery_metadata(metadata: &Value) -> Option<Value> {
    if metadata["mode"] == "local"
        || metadata["serverUrl"].as_str().unwrap_or("").is_empty()
        || !matches!(metadata["role"].as_str(), Some("owner" | "editor"))
    {
        return None;
    }
    let mut value = metadata.clone();
    let object = value.as_object_mut()?;
    object.remove("resources");
    object.remove("resourcePaths");
    object.insert("members".into(), json!([]));
    Some(value)
}

fn read_recovery(conn: &rusqlite::Connection, id: &str) -> Result<Option<Value>, String> {
    use rusqlite::OptionalExtension;
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key=?1",
            [format!("session-recovery:{id}")],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    raw.map(|raw| {
        serde_json::from_str::<Value>(&raw).map_err(|e| format!("共享恢复记录不可读：{e}"))
    })
    .transpose()
}

fn remember_recovery(conn: &rusqlite::Connection, metadata: &Value) -> Result<(), String> {
    let Some(mut value) = recovery_metadata(metadata) else {
        return Ok(());
    };
    let id = value["id"]
        .as_str()
        .ok_or("共享恢复记录缺少身份")?
        .to_string();
    if let Some(previous) = read_recovery(conn, &id)? {
        // 已发起的关闭只能由明确回执推进，迟到的缓存写入不能撤销它。
        if previous["close"].is_object() {
            return Ok(());
        }
        preserve_source_version(&mut value, &previous);
        if value["source"].is_null() && previous["source"].is_object() {
            value["source"] = previous["source"].clone();
        }
    }
    conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES (?1,?2)",
        rusqlite::params![format!("session-recovery:{id}"), value.to_string()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn preserve_source_version(metadata: &mut Value, previous: &Value) {
    // 覆盖或重新绑定后，迟到的缓存写入只能保存内容，不能恢复旧来源。
    if previous["sourceVersion"].is_string()
        && metadata["sourceVersion"] != previous["sourceVersion"]
    {
        metadata["sourceVersion"] = previous["sourceVersion"].clone();
        if let Some(source) = previous.get("source") {
            metadata["source"] = source.clone();
        } else {
            metadata.as_object_mut().unwrap().remove("source");
        }
    }
}

pub(crate) fn source_version(conn: &rusqlite::Connection, id: &str) -> Result<Value, String> {
    Ok(read_recovery(conn, id)?
        .map(|record| record["sourceVersion"].clone())
        .unwrap_or(Value::Null))
}

fn resolve_recovery_source(
    conn: &mut rusqlite::Connection,
    main: &MainConnection,
    id: &str,
) -> Result<Value, String> {
    use rusqlite::OptionalExtension;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let Some(mut record) = read_recovery(&tx, id)? else {
        return Ok(Value::Null);
    };
    let main_tx = capture::transaction(main).map_err(|e| e.to_string())?;
    let source = crate::database::resolve_collaboration_source(&main_tx, &record)?;
    main_tx.commit().map_err(|e| e.to_string())?;
    if source != record["source"] || !record["sourceVersion"].is_string() {
        if source.is_null() {
            record.as_object_mut().unwrap().remove("source");
        } else {
            record["source"] = source;
        }
        record["sourceVersion"] = json!(uuid::Uuid::new_v4().to_string());
        tx.execute(
            "UPDATE settings SET value=?1 WHERE key=?2",
            rusqlite::params![record.to_string(), format!("session-recovery:{id}")],
        )
        .map_err(|e| e.to_string())?;
        let cached: Option<String> = tx
            .query_row("SELECT metadata FROM sessions WHERE id=?1", [id], |row| {
                row.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(mut cached) = cached
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .filter(Value::is_object)
        {
            preserve_source_version(&mut cached, &record);
            tx.execute(
                "UPDATE sessions SET metadata=?1 WHERE id=?2",
                rusqlite::params![cached.to_string(), id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(record)
}

fn update_recovery(
    conn: &mut rusqlite::Connection,
    id: &str,
    action: &str,
) -> Result<Value, String> {
    use rusqlite::OptionalExtension;
    if action == "read" {
        return Ok(read_recovery(conn, id)?.unwrap_or(Value::Null));
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let Some(mut record) = read_recovery(&tx, id)? else {
        return if action == "release" {
            Ok(Value::Null)
        } else {
            Err("共享恢复记录不存在".into())
        };
    };
    match action {
        "confirm-close" => {
            if !record["close"].is_object() {
                return Err("关闭请求尚未持久保存".into());
            }
            record["close"]["confirmed"] = json!(true);
            record["status"] = json!("closed");
            record["leaving"] = json!(true);
        }
        "clear-close" => {
            if record["close"]["confirmed"] == true {
                return Err("已经结束的共享不能恢复编辑".into());
            }
            record
                .as_object_mut()
                .ok_or("共享恢复记录无效")?
                .remove("close");
            record["leaving"] = json!(false);
        }
        "release" => {
            if record["close"]["confirmed"] != true
                && !(record["status"] == "closed" && record["close"].is_null())
            {
                return Err("关闭结果尚未确认，不能清理共享记录".into());
            }
            record
                .as_object_mut()
                .ok_or("共享恢复记录无效")?
                .remove("close");
            record["status"] = json!("closed");
            record["leaving"] = json!(false);
        }
        _ => return Err("共享恢复操作无效".into()),
    }
    let cached: Option<String> = tx
        .query_row("SELECT metadata FROM sessions WHERE id=?1", [id], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(mut cached) = cached
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(Value::is_object)
    {
        for key in ["close", "status", "leaving"] {
            if let Some(value) = record.get(key) {
                cached[key] = value.clone();
            } else {
                cached.as_object_mut().unwrap().remove(key);
            }
        }
        tx.execute(
            "UPDATE sessions SET metadata=?1 WHERE id=?2",
            rusqlite::params![cached.to_string(), id],
        )
        .map_err(|e| e.to_string())?;
    }
    if action == "release" {
        tx.execute(
            "DELETE FROM settings WHERE key=?1",
            [format!("session-recovery:{id}")],
        )
        .map_err(|e| e.to_string())?;
    } else {
        tx.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES (?1,?2)",
            rusqlite::params![format!("session-recovery:{id}"), record.to_string()],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(record)
}

#[tauri::command]
pub fn collab_recovery(
    app: AppHandle,
    window: tauri::WebviewWindow,
    document_id: String,
    action: String,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    session_id(&document_id)?;
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    if action == "resolve-source" {
        let main = crate::database::open_active_database(&app)?;
        return resolve_recovery_source(&mut session_store(&app)?, &main, &document_id);
    }
    update_recovery(&mut session_store(&app)?, &document_id, &action)
}

pub(crate) fn open_session_store(
    directory: &std::path::Path,
) -> Result<rusqlite::Connection, String> {
    let path = directory.join("collaboration.db");
    let mut conn =
        rusqlite::Connection::open(&path).map_err(|e| format!("COLLAB_CACHE_FAILED: {e}"))?;
    cache_schema::prepare(&mut conn)?;
    Ok(conn)
}

fn session_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 256 || id.chars().any(char::is_control) {
        return Err("COLLAB_CACHE_ID: 文档身份无效".into());
    }
    Ok(())
}
fn last_sequence(conn: &rusqlite::Connection, id: &str) -> Result<i64, String> {
    conn.query_row(
        "SELECT coalesce(max(id),0) FROM updates WHERE document_id=?1",
        [id],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn collab_cache_read(
    app: AppHandle,
    document_id: String,
    preserve_corrupt: Option<bool>,
) -> Result<Value, String> {
    session_id(&document_id)?;
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    let mut connection = session_store(&app)?;
    read_cache_with_policy(
        &mut connection,
        &document_id,
        preserve_corrupt.unwrap_or(false),
    )
}

fn read_cache_with_policy(
    connection: &mut rusqlite::Connection,
    document_id: &str,
    preserve_corrupt: bool,
) -> Result<Value, String> {
    if preserve_corrupt {
        read_cache(connection, document_id)
    } else {
        read_cache_or_discard(connection, document_id)
    }
}

/// 完整恢复包提交后释放读不出的活动缓存，原材料保留待恢复。
fn read_cache_or_discard(
    connection: &mut rusqlite::Connection,
    document_id: &str,
) -> Result<Value, String> {
    match read_cache(connection, document_id) {
        Ok(value) => Ok(value),
        Err(reason) => {
            discard_cache(connection, document_id, &reason)?;
            Ok(Value::Null)
        }
    }
}

pub(crate) fn read_cache(
    connection: &mut rusqlite::Connection,
    document_id: &str,
) -> Result<Value, String> {
    use base64::Engine;
    use rusqlite::OptionalExtension;
    let document_id = document_id.to_string();
    let conn = connection.transaction().map_err(|e| e.to_string())?;
    let row: Option<(String, Vec<u8>, Option<String>)> = conn
        .query_row(
            "SELECT metadata,state,state_hash FROM sessions WHERE id=?1",
            [&document_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((metadata, state, hash)) = row else {
        return Ok(Value::Null);
    };
    if hash.as_deref() != Some(format!("{:x}", Sha256::digest(&state)).as_str()) {
        return Err("COLLAB_CACHE_CORRUPT: 本机快照校验失败，原文件已保留".into());
    }
    let mut statement = conn
        .prepare("SELECT state,hash FROM updates WHERE document_id=?1 ORDER BY id")
        .map_err(|e| e.to_string())?;
    let updates = statement
        .query_map([&document_id], |row| {
            Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut values = Vec::new();
    for update in updates {
        let (bytes, hash) = update.map_err(|e| e.to_string())?;
        if hash != format!("{:x}", Sha256::digest(&bytes)) {
            return Err("COLLAB_CACHE_CORRUPT: 本机增量校验失败，原文件已保留".into());
        }
        values.push(base64::engine::general_purpose::STANDARD.encode(bytes));
    }
    let metadata: Value = serde_json::from_str(&metadata).map_err(|e| e.to_string())?;
    let mut statement = conn.prepare("SELECT view_id,node_id,field,value,revision,sequence FROM input_drafts WHERE document_id=?1 AND baseline_id=?2 AND epoch=?3 AND applied=0").map_err(|e|e.to_string())?;
    let drafts = statement
        .query_map(
            rusqlite::params![
                document_id,
                metadata["baselineId"].as_str(),
                metadata["epoch"].as_i64()
            ],
            |row| {
                Ok(DraftConfirmation {
                    view_id: row.get(0)?,
                    node_id: row.get(1)?,
                    field: row.get(2)?,
                    value: row.get(3)?,
                    revision: row.get(4)?,
                    sequence: row.get(5)?,
                })
            },
        )
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    let (draft_revision, pending_drafts) = cache_drafts::observe(&conn, &document_id)?;
    Ok(
        json!({"metadata":metadata,"state":base64::engine::general_purpose::STANDARD.encode(state),"updates":values,"revision":cache_revision(&conn,&document_id)?,"inputDrafts":drafts,"draftRevision":draft_revision,"pendingDrafts":pending_drafts}),
    )
}

/// 完整材料和资源恢复持有与活动行释放在同一事务提交。
fn discard_cache(
    conn: &mut rusqlite::Connection,
    document_id: &str,
    reason: &str,
) -> Result<(), String> {
    discard_cache_with_revision(conn, document_id, reason, None, None)
}
fn discard_cache_with_revision(
    conn: &mut rusqlite::Connection,
    document_id: &str,
    reason: &str,
    expected: Option<&str>,
    expected_drafts: Option<&str>,
) -> Result<(), String> {
    use rusqlite::OptionalExtension;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let metadata: Option<String> = tx
        .query_row(
            "SELECT metadata FROM sessions WHERE id=?1",
            [document_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(metadata) = metadata else {
        return Ok(());
    };
    if let Some(expected) = expected {
        if cache_revision(&tx, document_id)? != expected {
            return Err("COLLAB_CACHE_CONFLICT: 释放缓存前仍有新输入".into());
        }
    }
    if let Some(expected) = expected_drafts {
        cache_drafts::assert_revision(&tx, document_id, expected)?;
    }
    cache_recovery::archive(&tx, document_id, reason)?;
    if let Ok(value) = serde_json::from_str::<Value>(&metadata) {
        if read_recovery(&tx, document_id)?.is_none() {
            remember_recovery(&tx, &value)?;
        }
    }
    // 资源队列与本机附件不可由远端正文重建，保留到明确退出共享时再释放。
    for table in ["updates", "input_drafts", "document_drafts"] {
        tx.execute(
            &format!("DELETE FROM {table} WHERE document_id=?1"),
            [document_id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.execute(
        "DELETE FROM entity_holds WHERE holder=?1",
        [format!("document:{document_id}")],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM sessions WHERE id=?1", [document_id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    crate::logger::warn(format!(
        "[collaboration] 协作缓存已保全为待恢复材料: {reason}"
    ));
    Ok(())
}

/// 缓存不能用于当前基线时，先保全完整材料再释放活动行。
#[tauri::command]
pub fn collab_cache_discard(
    app: AppHandle,
    document_id: String,
    reason: String,
    expected_revision: Option<String>,
    expected_draft_revision: Option<String>,
) -> Result<(), String> {
    session_id(&document_id)?;
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    let mut conn = session_store(&app)?;
    discard_cache_with_revision(
        &mut conn,
        &document_id,
        &reason.chars().take(200).collect::<String>(),
        expected_revision.as_deref(),
        expected_draft_revision.as_deref(),
    )
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftConfirmation {
    view_id: String,
    node_id: String,
    field: String,
    value: String,
    revision: String,
    sequence: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCacheWrite {
    #[serde(default)]
    confirmed_drafts: Vec<DraftConfirmation>,
    #[serde(default)]
    resources: Vec<String>,
    #[serde(default)]
    references: Vec<Value>,
    document_id: String,
    metadata: Value,
    state: String,
    expected_revision: Option<String>,
    history: Option<crate::content_history::ContentHistoryWrite>,
    replica_baseline: Option<String>,
}
fn cache_bytes(input: &SessionCacheWrite) -> Result<Vec<u8>, String> {
    use base64::Engine;
    session_id(&input.document_id)?;
    if input.metadata["id"] != input.document_id
        || !input.metadata.is_object()
        || input.state.len() > 12 * 1024 * 1024
        || input.metadata.to_string().len() > 1024 * 1024
    {
        return Err("COLLAB_CACHE_INVALID: 本机文档记录无效".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&input.state)
        .map_err(|_| "COLLAB_CACHE_INVALID: 增量编码无效".to_string())?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("COLLAB_CACHE_CAPACITY: 文档超过容量".into());
    }
    Ok(bytes)
}
fn cache_metadata(tx: &rusqlite::Transaction, input: &SessionCacheWrite) -> Result<String, String> {
    use rusqlite::OptionalExtension;
    if input.resources.len() > 100_000 || input.references.len() > 150_000 {
        return Err("COLLAB_CACHE_CAPACITY: 持有关系超过容量".into());
    }
    let previous: Option<String> = tx
        .query_row(
            "SELECT metadata FROM sessions WHERE id=?1",
            [&input.document_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let mut resources = BTreeSet::new();
    if let Some(previous) = previous {
        let previous: Value = serde_json::from_str(&previous).map_err(|e| e.to_string())?;
        if let Some(entries) = previous["resources"].as_array() {
            for value in entries {
                if let Some(value) = value.as_str() {
                    resources.insert(value.to_string());
                }
            }
        }
    }
    for resource in &input.resources {
        if resource.len() > 8192 {
            return Err("COLLAB_CACHE_CAPACITY: 资源引用过长".into());
        }
        resources.insert(resource.clone());
    }
    let mut metadata = input.metadata.clone();
    if let Some(previous) = read_recovery(tx, &input.document_id)? {
        preserve_source_version(&mut metadata, &previous);
    }
    let workspace = metadata["source"]["librarySourceId"]
        .as_str()
        .unwrap_or("application");
    for reference in &input.references {
        let source = reference["sourceId"]
            .as_str()
            .ok_or("COLLAB_REFERENCE_INVALID")?;
        let kind = reference["kind"]
            .as_str()
            .ok_or("COLLAB_REFERENCE_INVALID")?;
        let entity = reference["entityId"]
            .as_str()
            .ok_or("COLLAB_REFERENCE_INVALID")?;
        session_id(source)?;
        session_id(entity)?;
        if ![
            "whiteboard-content",
            "data-table",
            "project-item",
            "card",
            "article",
            "diary-moment",
            "whiteboard",
            "content",
            "video-note",
        ]
        .contains(&kind)
        {
            return Err("COLLAB_REFERENCE_INVALID".into());
        }
        tx.execute(
            "INSERT OR IGNORE INTO entity_holds VALUES (?1,?2,?3,?4,?5,?6)",
            rusqlite::params![
                workspace,
                format!("document:{}", input.document_id),
                if input.metadata["mode"] == "local" {
                    "undo"
                } else {
                    "shared-membership"
                },
                source,
                kind,
                entity
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    metadata["resources"] = json!(resources);
    remember_recovery(tx, &metadata)?;
    let result = metadata.to_string();
    if result.len() > 1024 * 1024 {
        return Err("COLLAB_CACHE_CAPACITY: 缓存元数据超过容量".into());
    }
    Ok(result)
}

fn cache_baseline(tx: &rusqlite::Transaction, input: &SessionCacheWrite) -> Result<bool, String> {
    use rusqlite::OptionalExtension;
    if let Some(record) = read_recovery(tx, &input.document_id)? {
        if record["close"].is_object()
            && (!input.state.is_empty() || input.metadata["close"] != record["close"])
        {
            return Err("COLLAB_CLOSING: 共享正在结束，不能继续写入正文".into());
        }
    }
    let previous: Option<String> = tx
        .query_row(
            "SELECT metadata FROM sessions WHERE id=?1",
            [&input.document_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(previous) = previous else {
        return Ok(false);
    };
    let previous: Value = serde_json::from_str(&previous)
        .map_err(|_| "COLLAB_CACHE_CORRUPT: 本机元数据损坏".to_string())?;
    cache_adoption::assert_local_binding(&previous, &input.metadata)?;
    if previous["baselineId"] != input.metadata["baselineId"]
        || previous["epoch"] != input.metadata["epoch"]
    {
        return Err("COLLAB_BASELINE_CHANGED: 必须先保全原副本再接收新代次".into());
    }
    Ok(true)
}
pub(crate) fn cache_revision(conn: &rusqlite::Connection, id: &str) -> Result<String, String> {
    let (hash, metadata): (String, String) = conn
        .query_row(
            "SELECT state_hash,metadata FROM sessions WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    Ok(format!(
        "{}:{:x}:{}",
        hash,
        Sha256::digest(metadata.as_bytes()),
        last_sequence(conn, id)?
    ))
}

#[tauri::command]
pub fn collab_cache_snapshot(app: AppHandle, payload: SessionCacheWrite) -> Result<String, String> {
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    let mut conn = session_store(&app)?;
    write_cache_snapshot(&mut conn, payload)
}
pub(crate) fn write_cache_snapshot(
    conn: &mut rusqlite::Connection,
    payload: SessionCacheWrite,
) -> Result<String, String> {
    write_cache_snapshot_inner(conn, payload, None, false, None)
}
fn write_cache_snapshot_with_adoption(
    conn: &mut rusqlite::Connection,
    payload: SessionCacheWrite,
    adoption: Option<&cache_adoption::CacheAdoption>,
    draft_revision: Option<&str>,
) -> Result<String, String> {
    write_cache_snapshot_inner(conn, payload, adoption, true, draft_revision)
}
fn write_cache_snapshot_inner(
    conn: &mut rusqlite::Connection,
    payload: SessionCacheWrite,
    adoption: Option<&cache_adoption::CacheAdoption>,
    recovery: bool,
    draft_revision: Option<&str>,
) -> Result<String, String> {
    let bytes = cache_bytes(&payload)?;
    if payload.replica_baseline.is_some() {
        return Err("同步历史基线必须与增量共同提交".into());
    }
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let existing_session = cache_baseline(&tx, &payload)?;
    if existing_session
        && payload.expected_revision.as_deref()
            != Some(cache_revision(&tx, &payload.document_id)?.as_str())
    {
        return Err("COLLAB_CACHE_CONFLICT: 本机增量仍在变化".into());
    }
    let metadata = cache_metadata(&tx, &payload)?;
    if recovery {
        if let Some(expected) = draft_revision {
            cache_drafts::assert_revision(&tx, &payload.document_id, expected)?;
        }
        cache_adoption::assert_binding(&tx, &payload.metadata)?;
    }
    tx.execute("INSERT INTO sessions(id,metadata,state,state_hash) VALUES (?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,state=excluded.state,state_hash=excluded.state_hash", rusqlite::params![payload.document_id,metadata,bytes,format!("{:x}",Sha256::digest(&bytes))]).map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM updates WHERE document_id=?1",
        [&payload.document_id],
    )
    .map_err(|e| e.to_string())?;
    confirm_input_drafts(&tx, &payload)?;
    // 压缩沿用原历史；草稿接纳会另写恢复版本，普通离线增量则需要完整起点。
    let reuse_history_head =
        existing_session && (!recovery || adoption.is_some_and(|plan| plan.recovered_input));
    crate::content_history::record_session_snapshot(
        &tx,
        &payload.metadata,
        &bytes,
        reuse_history_head,
    )?;
    if let Some(adoption) = adoption {
        cache_adoption::commit(&tx, &payload.metadata, &bytes, adoption)?;
    }
    let revision = cache_revision(&tx, &payload.document_id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(revision)
}
#[tauri::command]
pub fn collab_cache_append(app: AppHandle, payload: SessionCacheWrite) -> Result<String, String> {
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    let mut conn = session_store(&app)?;
    if payload.metadata["mode"] == "local"
        && payload
            .history
            .as_ref()
            .is_some_and(|write| write.is_action())
    {
        let mut main = crate::database::open_active_database(&app)?;
        if payload.metadata["source"]["databaseName"] != main.database_name() {
            return Err("DATABASE_REPLACED: 历史资料库已切换".into());
        }
        return write_cache_history_update(&mut main, &mut conn, payload);
    }
    write_cache_update(&mut conn, payload)
}
pub(crate) fn write_cache_history_update(
    main: &mut rusqlite::Connection,
    cache: &mut rusqlite::Connection,
    payload: SessionCacheWrite,
) -> Result<String, String> {
    crate::content_history::prepare(cache).map_err(|e| e.to_string())?;
    let tx = main
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let write = payload
        .history
        .as_ref()
        .ok_or("CONTENT_HISTORY_INVALID: 历史操作缺少依据")?;
    let proof = write
        .resource_proofs
        .as_ref()
        .and_then(|proofs| proofs.first())
        .ok_or("HISTORY_RESOURCE_UNAVAILABLE: 历史操作缺少资源依据")?;
    crate::history_resources::scope(&tx, &proof.scope)?;
    let bytes = cache_bytes(&payload)?;
    {
        let receipt = cache
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if crate::content_history::confirmed_action(
            &receipt,
            &payload.document_id,
            &payload.metadata,
            write,
            &bytes,
        )? {
            if !cache_baseline(&receipt, &payload)? {
                return Err("COLLAB_CACHE_MISSING: 本机快照尚未建立".into());
            }
            let revision = cache_revision(&receipt, &payload.document_id)?;
            receipt.commit().map_err(|e| e.to_string())?;
            return Ok(revision);
        }
    }
    crate::content_history::verify_resources(&tx, &payload.metadata, write)?;
    // 主库依据持锁至缓存事务结束，后到历史变化不能穿过确认窗口。
    write_cache_update(cache, payload)
}
pub(crate) fn write_cache_update(
    conn: &mut rusqlite::Connection,
    payload: SessionCacheWrite,
) -> Result<String, String> {
    let bytes = cache_bytes(&payload)?;
    let baseline = payload
        .replica_baseline
        .as_ref()
        .map(|encoded| {
            use base64::Engine;
            if bytes.is_empty()
                || payload.history.is_some()
                || payload.metadata["mode"] != "local"
                || encoded.len() > 12 * 1024 * 1024
            {
                return Err("同步历史基线参数无效".to_string());
            }
            let state = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|e| e.to_string())?;
            if state.is_empty() || state.len() > 8 * 1024 * 1024 {
                return Err("同步历史基线大小无效".to_string());
            }
            Ok(state)
        })
        .transpose()?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    if !cache_baseline(&tx, &payload)? {
        return Err("COLLAB_CACHE_MISSING: 本机快照尚未建立".into());
    }
    // 同一远端增量可能从不同视图到达，起点只能绑定生成它的耐久前缀。
    if let Some(expected) = &payload.expected_revision {
        if &cache_revision(&tx, &payload.document_id)? != expected {
            return Err("COLLAB_CACHE_CONFLICT: 本机缓存已变化".into());
        }
    } else if baseline.is_some()
        || (payload.metadata["mode"] == "local"
            && payload
                .history
                .as_ref()
                .is_some_and(|write| write.has_checkpoint()))
    {
        return Err("COLLAB_CACHE_CONFLICT: 完整历史状态缺少缓存修订".into());
    }
    if !bytes.is_empty() {
        let appended = tx
            .execute(
                cache_schema::APPEND_UPDATE,
                rusqlite::named_params! {
                    ":document": payload.document_id,
                    ":state": bytes,
                    ":hash": format!("{:x}", Sha256::digest(&bytes))
                },
            )
            .map_err(|e| e.to_string())?;
        if appended != 0 {
            if let Some(state) = baseline {
                crate::content_history::record_replica_baseline(&tx, &payload.metadata, &state)?;
            } else {
                crate::content_history::record(
                    &tx,
                    &payload.metadata,
                    &bytes,
                    false,
                    payload.history.as_ref(),
                )?;
            }
        }
    }
    let metadata = cache_metadata(&tx, &payload)?;
    tx.execute(
        "UPDATE sessions SET metadata=?1 WHERE id=?2",
        rusqlite::params![metadata, payload.document_id],
    )
    .map_err(|e| e.to_string())?;
    confirm_input_drafts(&tx, &payload)?;
    if let Some(write) = payload.history.as_ref() {
        crate::content_history::confirm_action(
            &tx,
            &payload.document_id,
            &payload.metadata,
            write,
            &bytes,
        )?;
    }
    let revision = cache_revision(&tx, &payload.document_id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(revision)
}

fn confirm_input_drafts(
    conn: &rusqlite::Connection,
    payload: &SessionCacheWrite,
) -> Result<(), String> {
    for draft in &payload.confirmed_drafts {
        for value in [&draft.view_id, &draft.node_id, &draft.field] {
            session_id(value)?;
        }
        if draft.sequence < 1 || draft.value.len() > 8 * 1024 * 1024 {
            return Err("输入草稿确认无效".into());
        }
        conn.execute("UPDATE input_drafts SET applied=1 WHERE document_id=?1 AND baseline_id=?2 AND epoch=?3 AND view_id=?4 AND node_id=?5 AND field=?6 AND sequence=?7 AND value=?8 AND revision=?9",rusqlite::params![payload.document_id,payload.metadata["baselineId"].as_str(),payload.metadata["epoch"].as_i64(),draft.view_id,draft.node_id,draft.field,draft.sequence,draft.value,draft.revision]).map_err(|e|e.to_string())?;
    }
    Ok(())
}
#[tauri::command]
pub fn collab_cache_list(app: AppHandle) -> Result<Vec<Value>, String> {
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    let mut conn = session_store(&app)?;
    list_cache(&mut conn)
}
/// 元数据读不出的缓存行备份后丢弃，不让整份列表失败。
fn list_cache(conn: &mut rusqlite::Connection) -> Result<Vec<Value>, String> {
    let rows = conn
        .prepare("SELECT id,metadata FROM sessions WHERE json_valid(metadata)=0 OR coalesce(json_extract(metadata,'$.mode'),'shared')='shared' ORDER BY id")
        .and_then(|mut statement| {
            statement
                .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .map_err(|e| e.to_string())?;
    let mut values = Vec::new();
    for (id, metadata) in rows {
        match serde_json::from_str::<Value>(&metadata) {
            Ok(value) if value.is_object() => {
                remember_recovery(conn, &value)?;
                values.push(read_recovery(conn, &id)?.unwrap_or(value));
            }
            _ => discard_cache(conn, &id, "协作缓存元数据不可读")?,
        }
    }
    let recovery = conn
        .prepare("SELECT value FROM settings WHERE key LIKE 'session-recovery:%'")
        .and_then(|mut query| {
            query
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .map_err(|e| e.to_string())?;
    for value in recovery
        .into_iter()
        .filter_map(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        if !values.iter().any(|cached| cached["id"] == value["id"]) {
            values.push(value);
        }
    }
    Ok(values)
}

#[cfg(test)]
mod cache_tests {
    use super::*;
    use base64::Engine;
    fn database() -> rusqlite::Connection {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../packages/db-schema/schema/collaboration.sql"
        ))
        .unwrap();
        crate::content_history::prepare(&db).unwrap();
        db
    }
    fn payload(bytes: &[u8], expected: Option<String>) -> SessionCacheWrite {
        SessionCacheWrite {
            confirmed_drafts: vec![],
            resources: vec![],
            references: vec![],
            document_id: "doc".into(),
            metadata: json!({"id":"doc","baselineId":"base","epoch":0}),
            state: base64::engine::general_purpose::STANDARD.encode(bytes),
            expected_revision: expected,
            history: None,
            replica_baseline: None,
        }
    }
    #[test]
    fn preserved_reads_keep_corrupt_snapshot_updates_and_metadata_in_place() {
        for damage in ["snapshot", "update", "metadata"] {
            let mut db = database();
            write_cache_snapshot(&mut db, payload(&[1], None)).unwrap();
            write_cache_update(&mut db, payload(&[2], None)).unwrap();
            db.execute_batch(match damage {
                "snapshot" => "UPDATE sessions SET state=x'03'",
                "update" => "UPDATE updates SET state=x'04'",
                _ => "UPDATE sessions SET metadata='broken'",
            })
            .unwrap();
            let snapshot = |db: &rusqlite::Connection| {
                let session: (String, Vec<u8>, Option<String>) = db
                    .query_row(
                        "SELECT metadata,state,state_hash FROM sessions WHERE id='doc'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .unwrap();
                let updates = db
                    .prepare("SELECT state,hash FROM updates ORDER BY id")
                    .unwrap()
                    .query_map([], |row| {
                        Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, Option<String>>(1)?))
                    })
                    .unwrap()
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .unwrap();
                (session, updates)
            };
            let before = snapshot(&db);
            let directory =
                std::env::temp_dir().join(format!("tau-preserved-cache-{}", uuid::Uuid::new_v4()));
            assert!(read_cache_with_policy(&mut db, "doc", true).is_err());
            assert_eq!(snapshot(&db), before);
            assert!(!directory.exists());
        }
    }
    #[test]
    fn downloading_a_double_suffix_library_preserves_ambiguous_and_foreign_sessions() {
        let db = database();
        for (id, source) in [
            (
                "mine",
                json!({"librarySourceId":"B", "databaseName":"archive.db"}),
            ),
            (
                "foreign",
                json!({"librarySourceId":"A", "databaseName":"archive.db.db"}),
            ),
            ("ambiguous", json!({"databaseName":"archive.db"})),
            ("legacy", json!({"databaseName":"archive.db.db"})),
        ] {
            db.execute(
                "INSERT INTO sessions(id,metadata,state) VALUES(?1,?2,X'00')",
                rusqlite::params![id, json!({"mode":"local","source":source}).to_string()],
            )
            .unwrap();
        }
        let registered = ["archive.db", "archive.db.db"].map(|name| crate::models::DatabaseItem {
            name: name.into(),
            version: 0,
        });
        release_library_sessions(&db, "archive.db.db", Some("B"), &registered).unwrap();
        let remaining: Vec<String> = db
            .prepare("SELECT id FROM sessions ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(remaining, ["ambiguous", "foreign"]);
    }

    #[test]
    fn rejoin_discards_only_the_replaced_local_generation_of_the_same_source() {
        let db = database();
        for (id, name, generation) in [
            ("old", "a.db", "previous"),
            ("sibling", "b.db", "sibling"),
            ("fresh", "a.db", "fresh"),
        ] {
            let metadata = json!({"mode":"local","source":{"librarySourceId":"source","databaseName":name,"generation":generation,"contentDocumentId":"doc"}});
            db.execute(
                "INSERT INTO sessions(id,metadata,state) VALUES(?1,?2,x'01')",
                rusqlite::params![id, metadata.to_string()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO document_drafts VALUES(?1,'source',?1,'base',0,x'02','digest',1,0)",
                [id],
            )
            .unwrap();
            let key = format!("doc:{generation}");
            db.execute(
                "INSERT INTO node_views VALUES('source',?1,'node','local','{}','1')",
                [&key],
            )
            .unwrap();
            db.execute("INSERT INTO migrations VALUES(?1,'source',?1,'{}')", [&key])
                .unwrap();
        }
        let registered = ["a.db", "b.db"].map(|name| crate::models::DatabaseItem {
            name: name.into(),
            version: 0,
        });
        release_rejoined_sessions(&db, "a.db", "source", "previous", &registered).unwrap();
        let values = |sql: &str| {
            db.prepare(sql)
                .unwrap()
                .query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(
            values("SELECT id FROM sessions ORDER BY id"),
            ["fresh", "sibling"]
        );
        for table in ["node_views", "migrations"] {
            assert_eq!(
                values(&format!(
                    "SELECT document_id FROM {table} ORDER BY document_id"
                )),
                ["doc:fresh", "doc:sibling"]
            );
        }
        assert_eq!(
            values("SELECT document_id FROM document_drafts ORDER BY document_id"),
            ["fresh", "sibling"]
        );
    }

    fn shared_payload() -> SessionCacheWrite {
        let mut initial = payload(&[1, 2], None);
        initial.metadata = json!({
            "id":"doc", "baselineId":"base", "epoch":0, "mode":"shared",
            "role":"owner", "status":"active", "serverUrl":"https://collab.test",
            "source": {"librarySourceId":"library", "databaseName":"data.db", "contentId":7,
                "contentCreatedAt":10, "contentDocumentId":"body", "projectionRevision":"observed"}
        });
        initial
    }

    #[test]
    fn downloading_detaches_recovery_and_late_writes_keep_shared_edits_and_drafts() {
        // 整库下载曾只清缓存来源，重启又从恢复记录取回旧关联，导致无法结束共享。
        let mut db = database();
        let stale = shared_payload();
        write_cache_snapshot(&mut db, shared_payload()).unwrap();
        db.execute_batch("INSERT INTO input_drafts VALUES('library','doc','base',0,'view','node','code','draft','revision',1,0,1);
            INSERT INTO document_drafts VALUES('source-view','library','doc','base',0,X'03','digest',1,0);
            INSERT INTO entity_holds VALUES('library','document:doc','shared-membership','library','content','body');
            INSERT INTO resources VALUES('image','doc','image.png','image/png','/image.png',0);").unwrap();
        release_library_sessions(&db, "data.db", Some("library"), &[]).unwrap();
        assert!(read_recovery(&db, "doc")
            .unwrap()
            .unwrap()
            .get("source")
            .is_none());
        let mut late = stale;
        late.state = "Aw==".into();
        write_cache_update(&mut db, late).unwrap();
        let metadata: String = db
            .query_row("SELECT metadata FROM sessions WHERE id='doc'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(serde_json::from_str::<Value>(&metadata)
            .unwrap()
            .get("source")
            .is_none());
        assert!(read_recovery(&db, "doc")
            .unwrap()
            .unwrap()
            .get("source")
            .is_none());
        for table in [
            "input_drafts",
            "document_drafts",
            "entity_holds",
            "resources",
            "updates",
        ] {
            let retained: bool = db
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM {table})"),
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(retained, "整库覆盖不能清除共享房间的 {table}");
        }
    }

    fn shared_main_database() -> MainConnection {
        let main = rusqlite::Connection::open_in_memory().unwrap();
        main.execute_batch(include_str!(
            "../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        main.execute_batch("INSERT INTO library_identity VALUES(1,'library','base',NULL,1);
            INSERT INTO contents(id,create_time,update_time) VALUES(7,10,10);
            INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)
                VALUES(7,'body',4,'[]','downloaded');
            INSERT INTO collaboration_bindings(content_id,content_created_at,server_url,document_id,source_type,source_id,source_title)
                VALUES(7,10,'https://collab.test','doc','article',1,'Title');").unwrap();
        MainConnection::new(main)
    }

    #[test]
    fn downloading_rebinds_from_the_new_library_without_rebasing_later_conflicts() {
        let mut db = database();
        let mut main = shared_main_database();
        capture::enable_for_test(&mut main, &["collaboration_bindings"]);
        write_cache_snapshot(&mut db, shared_payload()).unwrap();
        release_library_sessions(&db, "data.db", Some("library"), &[]).unwrap();
        let rebound = resolve_recovery_source(&mut db, &main, "doc").unwrap();
        assert_eq!(rebound["source"]["projectionRevision"], "downloaded");
        main.execute("UPDATE content_documents SET revision='concurrent'", [])
            .unwrap();
        let observed = resolve_recovery_source(&mut db, &main, "doc").unwrap();
        assert_eq!(observed["source"]["projectionRevision"], "downloaded");
        assert_eq!(observed["sourceVersion"], rebound["sourceVersion"]);
        assert_eq!(capture::pending_for_test(&main), 0);
        main.execute(
            "UPDATE collaboration_bindings SET content_created_at=11",
            [],
        )
        .unwrap();
        let before = capture::pending_for_test(&main);
        main.execute_batch("CREATE TEMP TRIGGER fail_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'capture fault'); END").unwrap();
        assert!(resolve_recovery_source(&mut db, &main, "doc")
            .unwrap_err()
            .contains("capture fault"));
        assert_eq!(capture::pending_for_test(&main), before);
        assert_eq!(read_recovery(&db, "doc").unwrap(), Some(observed));
        main.execute_batch("DROP TRIGGER fail_capture").unwrap();
        let detached = resolve_recovery_source(&mut db, &main, "doc").unwrap();
        assert_eq!(capture::pending_for_test(&main), before + 1);
        assert!(detached.get("source").is_none());
        assert_ne!(detached["sourceVersion"], rebound["sourceVersion"]);
        let invalid_binding: bool = main
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM collaboration_bindings)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!invalid_binding);
        let mut late = shared_payload();
        late.metadata = rebound;
        write_cache_update(&mut db, late).unwrap();
        assert!(read_recovery(&db, "doc")
            .unwrap()
            .unwrap()
            .get("source")
            .is_none());
    }

    #[test]
    fn downloading_keeps_pending_close_receipts_after_detaching_the_original_content() {
        let mut db = database();
        let main = shared_main_database();
        main.execute("DELETE FROM collaboration_bindings", [])
            .unwrap();
        let mut closing = shared_payload();
        closing.metadata["close"] = json!({"revision":"closing","confirmed":false});
        closing.metadata["leaving"] = json!(true);
        write_cache_snapshot(&mut db, closing).unwrap();
        release_library_sessions(&db, "data.db", Some("library"), &[]).unwrap();
        db.execute("UPDATE sessions SET metadata='{broken'", [])
            .unwrap();
        let detached = resolve_recovery_source(&mut db, &main, "doc").unwrap();
        assert_eq!(detached["close"]["revision"], "closing");
        assert!(detached.get("source").is_none());
        assert!(update_recovery(&mut db, "doc", "release").is_err());
        update_recovery(&mut db, "doc", "confirm-close").unwrap();
        update_recovery(&mut db, "doc", "release").unwrap();
        assert!(read_recovery(&db, "doc").unwrap().is_none());
    }

    #[test]
    fn local_history_keeps_previous_edits_after_cache_snapshot_compaction() {
        let mut db = database();
        let local = |bytes: &[u8], expected| {
            let mut payload = payload(bytes, expected);
            payload.metadata["mode"] = json!("local");
            payload.metadata["source"] = json!({
                "librarySourceId": "library",
                "contentDocumentId": "body",
            });
            payload
        };
        write_cache_snapshot(&mut db, local(&[1], None)).unwrap();
        let revision = write_cache_update(&mut db, local(&[2], None)).unwrap();
        write_cache_update(&mut db, local(&[2], None)).unwrap();
        write_cache_snapshot(&mut db, local(&[1, 2], Some(revision))).unwrap();
        let archive = db
            .prepare("SELECT state FROM local_content_history ORDER BY sequence")
            .unwrap()
            .query_map([], |row| row.get::<_, Vec<u8>>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(archive, vec![vec![1], vec![2]]);
    }
    #[test]
    fn replica_updates_preserve_edits_and_only_seed_the_next_local_history() {
        let mut db = database();
        let local = |value, baseline: Option<&[u8]>| {
            let mut input = payload(&[value], None);
            input.metadata["mode"] = json!("local");
            input.metadata["source"] =
                json!({"librarySourceId":"library","contentDocumentId":"body"});
            input.replica_baseline =
                baseline.map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes));
            input
        };
        let start = write_cache_snapshot(&mut db, local(1, None)).unwrap();
        let revision = write_cache_update(&mut db, local(2, None)).unwrap();
        let mut stale = local(3, Some(&[1, 3]));
        stale.expected_revision = Some(start);
        assert!(write_cache_update(&mut db, stale)
            .unwrap_err()
            .starts_with("COLLAB_CACHE_CONFLICT"));
        assert_eq!(cache_revision(&db, "doc").unwrap(), revision);
        let mut append = |value, state: Option<&[u8]>| {
            let mut update = local(value, state);
            update.expected_revision = Some(cache_revision(&db, "doc").unwrap());
            write_cache_update(&mut db, update).unwrap();
        };
        append(3, Some(&[1, 2, 3]));
        append(4, Some(&[1, 2, 3, 4]));
        append(5, None);
        append(4, Some(&[1, 2, 3, 4]));
        append(6, Some(&[1, 2, 3, 4, 5, 6]));
        let rows = db.prepare("SELECT json_extract(metadata,'$.kind'),state,checkpoint FROM local_content_history ORDER BY sequence").unwrap()
            .query_map([],|row| Ok((row.get::<_,String>(0)?,row.get::<_,Vec<u8>>(1)?,row.get::<_,i64>(2)?))).unwrap()
            .collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(
            rows,
            vec![
                ("baseline".into(), vec![1], 0),
                ("edit".into(), vec![2], 0),
                ("baseline".into(), vec![1, 2, 3, 4], 2),
                ("edit".into(), vec![5], 2),
                ("baseline".into(), vec![1, 2, 3, 4, 5, 6], 4),
            ]
        );
    }
    #[test]
    fn local_history_merges_into_expected_unsealed_head_and_appends_otherwise() {
        let mut db = database();
        let write = |bytes: &[u8], operation: &str, merge: Option<(&str, &[u8])>| {
            let mut payload = payload(bytes, None);
            payload.metadata["mode"] = json!("local");
            payload.metadata["source"] = json!({
                "librarySourceId": "library",
                "contentDocumentId": "body",
            });
            payload.history = Some(serde_json::from_value(json!({
                "operationId": operation,
                "mergeInto": merge.map(|(target, _)| target),
                "mergedState": merge.map(|(_, state)| base64::engine::general_purpose::STANDARD.encode(state)),
            })).unwrap());
            payload
        };
        write_cache_snapshot(&mut db, write(&[1], "seed", None)).unwrap();
        write_cache_update(&mut db, write(&[2], "a", None)).unwrap();
        write_cache_update(&mut db, write(&[3], "b", Some(("a", &[2, 3])))).unwrap();
        crate::content_history::seal(&db, &json!(["library", "body"]).to_string(), 1).unwrap();
        write_cache_update(&mut db, write(&[4], "c", Some(("b", &[2, 3, 4])))).unwrap();
        // 客户端以为最新记录仍是 b，实际已是 c：不改写，另起一条。
        write_cache_update(&mut db, write(&[5], "d", Some(("b", &[2, 3, 5])))).unwrap();
        let rows = db
            .prepare("SELECT operation_id,state FROM local_content_history ORDER BY sequence")
            .unwrap()
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                ("baseline:0".into(), vec![1]),
                ("b".into(), vec![2, 3]),
                ("c".into(), vec![4]),
                ("d".into(), vec![5]),
            ]
        );
    }
    #[test]
    fn recovery_preserves_source_close_and_retry_after_cache_corruption() {
        let directory = std::env::temp_dir().join(format!("tau-recovery-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let mut db = open_session_store(&directory).unwrap();
        let mut initial = payload(&[1, 2], None);
        initial.metadata["mode"] = json!("shared");
        initial.metadata["role"] = json!("owner");
        initial.metadata["status"] = json!("active");
        initial.metadata["serverUrl"] = json!("https://collab.test");
        initial.metadata["source"] = json!({"librarySourceId":"library","contentDocumentId":"body","projectionRevision":"observed","contentId":7});
        write_cache_snapshot(&mut db, initial).unwrap();
        db.execute("UPDATE sessions SET metadata='{broken'", [])
            .unwrap();
        assert!(read_cache_or_discard(&mut db, "doc").unwrap().is_null());
        let record = read_recovery(&db, "doc").unwrap().unwrap();
        assert_eq!(record["source"]["projectionRevision"], "observed");
        assert_eq!(list_cache(&mut db).unwrap()[0]["source"], record["source"]);
        let mut rebuilt = payload(&[3], None);
        rebuilt.metadata = record;
        write_cache_snapshot(&mut db, rebuilt).unwrap();
        let mut closing = payload(&[], None);
        closing.metadata = read_recovery(&db, "doc").unwrap().unwrap();
        closing.metadata["close"] = json!({"revision":"final-revision","confirmed":false});
        closing.metadata["leaving"] = json!(true);
        write_cache_update(&mut db, closing).unwrap();
        assert!(write_cache_update(&mut db, payload(&[4], None))
            .unwrap_err()
            .contains("CLOSING"));
        db.execute("UPDATE sessions SET state_hash='broken'", [])
            .unwrap();
        assert!(read_cache_or_discard(&mut db, "doc").unwrap().is_null());
        drop(db);
        let mut db = open_session_store(&directory).unwrap();
        assert_eq!(
            list_cache(&mut db).unwrap()[0]["close"]["revision"],
            "final-revision"
        );
        assert!(update_recovery(&mut db, "doc", "release").is_err());
        update_recovery(&mut db, "doc", "confirm-close").unwrap();
        assert!(update_recovery(&mut db, "doc", "clear-close").is_err());
        update_recovery(&mut db, "doc", "release").unwrap();
        assert!(read_recovery(&db, "doc").unwrap().is_none());
        assert!(update_recovery(&mut db, "doc", "release")
            .unwrap()
            .is_null());
        drop(db);
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn drafts_are_confirmed_with_durable_state_and_late_receipts_keep_newer_input() {
        let mut db = database();
        write_cache_snapshot(&mut db, payload(&[1], None)).unwrap();
        let draft = |sequence, value: &str| InputDraft {
            document_id: "doc".into(),
            local_source: None,
            baseline_id: "base".into(),
            epoch: 0,
            view_id: "view".into(),
            node_id: "node".into(),
            field: "code".into(),
            value: value.into(),
            revision: format!("r{sequence}"),
            sequence,
            base_value: None,
        };
        let confirmation = |sequence, value: &str| DraftConfirmation {
            view_id: "view".into(),
            node_id: "node".into(),
            field: "code".into(),
            value: value.into(),
            revision: format!("r{sequence}"),
            sequence,
        };
        let applied = |db: &rusqlite::Connection| {
            db.query_row("SELECT applied FROM input_drafts", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
        };
        save_input_draft(&db, draft(1, "A")).unwrap();
        let mut failed = payload(&[2], None);
        failed.confirmed_drafts = vec![confirmation(1, "A")];
        failed.references = vec![json!({"bad":"reference"})];
        assert!(write_cache_update(&mut db, failed).is_err());
        assert_eq!(applied(&db), 0);
        assert_eq!(
            db.query_row("SELECT count(*) FROM updates", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        let mut saved = payload(&[2], None);
        saved.confirmed_drafts = vec![confirmation(1, "A")];
        write_cache_update(&mut db, saved).unwrap();
        assert_eq!(applied(&db), 1);
        save_input_draft(&db, draft(1, "A")).unwrap();
        assert_eq!(applied(&db), 1);
        save_input_draft(&db, draft(2, "AB")).unwrap();
        assert_eq!(applied(&db), 0);
        let mut late = payload(&[3], None);
        late.confirmed_drafts = vec![confirmation(1, "A")];
        write_cache_update(&mut db, late).unwrap();
        assert_eq!(applied(&db), 0);
        let mut wrong = payload(&[4], None);
        wrong.metadata["baselineId"] = json!("other");
        wrong.confirmed_drafts = vec![confirmation(2, "AB")];
        assert!(write_cache_update(&mut db, wrong).is_err());
        assert_eq!(applied(&db), 0);
        let mut saved = payload(&[5], Some(cache_revision(&db, "doc").unwrap()));
        saved.confirmed_drafts = vec![confirmation(2, "AB")];
        write_cache_snapshot(&mut db, saved).unwrap();
        assert_eq!(applied(&db), 1);
    }
    #[test]
    fn stale_compaction_cannot_delete_new_updates_or_new_snapshot() {
        let mut db = database();
        let original = write_cache_snapshot(&mut db, payload(&[1], None)).unwrap();
        write_cache_update(&mut db, payload(&[2], None)).unwrap();
        assert!(write_cache_snapshot(&mut db, payload(&[3], Some(original))).is_err());
        let observed = cache_revision(&db, "doc").unwrap();
        let installed =
            write_cache_snapshot(&mut db, payload(&[3], Some(observed.clone()))).unwrap();
        assert!(write_cache_snapshot(&mut db, payload(&[4], Some(observed))).is_err());
        assert_eq!(cache_revision(&db, "doc").unwrap(), installed);
        assert_eq!(last_sequence(&db, "doc").unwrap(), 0);
    }
    #[test]
    fn baseline_conflict_preserves_original_and_repeated_update_is_idempotent() {
        let mut db = database();
        write_cache_snapshot(&mut db, payload(&[1], None)).unwrap();
        write_cache_update(&mut db, payload(&[2], None)).unwrap();
        write_cache_update(&mut db, payload(&[2], None)).unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM updates", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        let before = cache_revision(&db, "doc").unwrap();
        let mut changed = payload(&[3], Some(before.clone()));
        changed.metadata["baselineId"] = json!("new");
        assert!(write_cache_snapshot(&mut db, changed).is_err());
        assert_eq!(cache_revision(&db, "doc").unwrap(), before);
    }
    #[test]
    fn replaced_references_and_resources_remain_held_for_undo() {
        let mut db = database();
        let mut first = payload(&[1], None);
        first.resources = vec!["tau-collab-local:first".into()];
        first.references =
            vec![json!({"sourceId":"source","kind":"data-table","entityId":"first"})];
        write_cache_snapshot(&mut db, first).unwrap();
        let mut second = payload(&[2], None);
        second.resources = vec!["tau-collab-local:second".into()];
        second.references =
            vec![json!({"sourceId":"source","kind":"data-table","entityId":"second"})];
        write_cache_update(&mut db, second).unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM entity_holds", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        let metadata: String = db
            .query_row("SELECT metadata FROM sessions WHERE id='doc'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&metadata).unwrap()["resources"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let mut bad = payload(&[3], None);
        bad.references = vec![json!({"sourceId":"source","kind":"unknown","entityId":"wrong"})];
        assert!(write_cache_update(&mut db, bad).is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM updates", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn corrupt_cache_is_backed_up_and_read_as_missing() {
        let directory = std::env::temp_dir().join(format!("tau-collab-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let mut db = open_session_store(&directory).unwrap();
        write_cache_snapshot(&mut db, payload(&[1, 2], None)).unwrap();
        write_cache_update(&mut db, payload(&[3], None)).unwrap();
        db.execute("INSERT INTO resources VALUES ('queued','doc','image.png','image/png','/resources/image.png',0)", []).unwrap();
        db.execute("INSERT INTO resources VALUES ('video','doc','clip.mp4','video/mp4','/resources/clip.mp4',2)", []).unwrap();
        db.execute("UPDATE sessions SET state_hash='broken'", [])
            .unwrap();
        assert_eq!(read_cache_or_discard(&mut db, "doc").unwrap(), Value::Null);
        for (table, expected) in [("updates", 1), ("resources", 2)] {
            assert_eq!(db.query_row("SELECT count(*) FROM cache_recovery_members m JOIN recovery_records r ON r.id=m.record_id WHERE r.table_name=?1",[table],|row|row.get::<_,i64>(0)).unwrap(),expected);
        }
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM cache_recovery_batches WHERE status='pending'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM resources WHERE document_id='doc'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM updates", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        // 丢弃后可按权威数据重新建立同一篇缓存
        write_cache_snapshot(&mut db, payload(&[4], None)).unwrap();
        assert!(read_cache_or_discard(&mut db, "doc").unwrap().is_object());
        // Windows 不允许删除仍被 SQLite 打开着的数据库文件，清理前先关闭连接
        drop(db);
        fs::remove_dir_all(&directory).unwrap();
    }
    #[test]
    fn unreadable_metadata_does_not_fail_the_list() {
        let directory = std::env::temp_dir().join(format!("tau-collab-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let mut db = open_session_store(&directory).unwrap();
        write_cache_snapshot(&mut db, payload(&[1], None)).unwrap();
        db.execute(
            "INSERT INTO sessions(id,metadata,state,state_hash) VALUES ('bad','{oops',x'00',NULL)",
            [],
        )
        .unwrap();
        let listed = list_cache(&mut db).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(db.query_row("SELECT count(*) FROM cache_recovery_batches WHERE document_id='bad' AND status='pending'",[],|row|row.get::<_,i64>(0)).unwrap(),1);
        drop(db);
        fs::remove_dir_all(&directory).unwrap();
    }
    #[test]
    fn newer_cache_version_preserves_original_unconfirmed_material() {
        let directory = std::env::temp_dir().join(format!("tau-collab-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        {
            let old = rusqlite::Connection::open(directory.join("collaboration.db")).unwrap();
            old.execute_batch(include_str!(
                "../../../../packages/db-schema/schema/collaboration.sql"
            ))
            .unwrap();
            old.execute_batch("PRAGMA user_version=9; INSERT INTO settings VALUES ('owner-image:doc:asset','https://owner.test/image.png'); INSERT INTO resources VALUES ('queued','doc','image.png','image/png','/resources/image.png',0);")
                .unwrap();
            old.execute("INSERT INTO sessions(id,metadata,state) VALUES ('doc',?1,x'00')", [json!({
                "id":"doc","mode":"shared","role":"owner","status":"active","serverUrl":"https://collab.test",
                "source":{"librarySourceId":"original-library","contentDocumentId":"body","projectionRevision":"observed"}
            }).to_string()]).unwrap();
        }
        let path = directory.join("collaboration.db");
        let original = fs::read(&path).unwrap();
        assert!(open_session_store(&directory)
            .unwrap_err()
            .contains("COLLAB_CACHE_UPGRADE_REQUIRED"));
        assert_eq!(fs::read(path).unwrap(), original);
        assert!(!directory.join("discarded").exists());
        fs::remove_dir_all(&directory).unwrap();
    }
    #[test]
    fn metadata_only_update_invalidates_old_compaction() {
        let mut db = database();
        let before = write_cache_snapshot(&mut db, payload(&[1], None)).unwrap();
        let mut update = payload(&[], None);
        update.metadata["source"] = json!({"projectionRevision":"new"});
        write_cache_update(&mut db, update).unwrap();
        assert!(write_cache_snapshot(&mut db, payload(&[1], Some(before))).is_err());
    }
}

fn view_scope(conn: &rusqlite::Connection, document_id: &str) -> Result<(String, String), String> {
    session_id(document_id)?;
    let metadata: String = conn
        .query_row(
            "SELECT metadata FROM sessions WHERE id=?1",
            [document_id],
            |row| row.get(0),
        )
        .map_err(|_| "COLLAB_CACHE_MISSING: 本机文档尚未就绪".to_string())?;
    let value: Value = serde_json::from_str(&metadata).map_err(|e| e.to_string())?;
    let mut document = value["source"]["contentDocumentId"]
        .as_str()
        .unwrap_or(document_id)
        .to_string();
    if let Some(generation) = value["source"]["generation"]
        .as_str()
        .filter(|value| !value.is_empty())
    {
        document.push(':');
        document.push_str(generation);
    }
    Ok((
        value["source"]["librarySourceId"]
            .as_str()
            .unwrap_or("application")
            .to_string(),
        document,
    ))
}
#[tauri::command]
pub fn collab_node_views(app: AppHandle, document_id: String) -> Result<Value, String> {
    let conn = session_store(&app)?;
    let (workspace, document) = view_scope(&conn, &document_id)?;
    let mut query = conn
        .prepare("SELECT node_id,value FROM node_views WHERE workspace_id=?1 AND document_id=?2")
        .map_err(|e| e.to_string())?;
    let rows = query
        .query_map(rusqlite::params![workspace, document], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut result = serde_json::Map::new();
    for row in rows {
        let (id, value) = row.map_err(|e| e.to_string())?;
        result.insert(id, serde_json::from_str(&value).map_err(|e| e.to_string())?);
    }
    Ok(Value::Object(result))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeViewPatch {
    document_id: String,
    node_id: String,
    owner: String,
    patch: Value,
}
#[tauri::command]
pub fn collab_update_node_view(app: AppHandle, payload: NodeViewPatch) -> Result<Value, String> {
    use rusqlite::OptionalExtension;
    session_id(&payload.node_id)?;
    session_id(&payload.owner)?;
    let patch = payload
        .patch
        .as_object()
        .ok_or("COLLAB_VIEW_INVALID: 视图状态必须是对象")?;
    if payload.patch.to_string().len() > 65536
        || patch
            .keys()
            .any(|key| ["__proto__", "constructor", "prototype"].contains(&key.as_str()))
    {
        return Err("COLLAB_VIEW_INVALID: 视图状态超过限制或包含保留键".into());
    }
    let mut conn = session_store(&app)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let (workspace, document) = view_scope(&tx, &payload.document_id)?;
    let old: Option<String> = tx.query_row("SELECT value FROM node_views WHERE workspace_id=?1 AND document_id=?2 AND node_id=?3 AND owner=?4", rusqlite::params![workspace,document,payload.node_id,payload.owner], |row| row.get(0)).optional().map_err(|e| e.to_string())?;
    let mut value: Value =
        serde_json::from_str(old.as_deref().unwrap_or("{}")).map_err(|e| e.to_string())?;
    let object = value
        .as_object_mut()
        .ok_or("COLLAB_VIEW_INVALID: 原视图状态损坏")?;
    object.extend(patch.clone());
    if value.to_string().len() > 65536 {
        return Err("COLLAB_VIEW_INVALID: 视图状态超过限制".into());
    }
    let json = value.to_string();
    tx.execute("INSERT INTO node_views(workspace_id,document_id,node_id,owner,value,revision) VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(workspace_id,document_id,node_id,owner) DO UPDATE SET value=excluded.value,revision=excluded.revision", rusqlite::params![workspace,document,payload.node_id,payload.owner,json,format!("{:x}",Sha256::digest(json.as_bytes()))]).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(value)
}

pub(crate) static CACHE_WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 整库被同步下载替换后，本库的正文缓存对应的是旧库：本地会话删除，共享会话解除来源。
pub(crate) fn release_library_sessions(
    conn: &rusqlite::Connection,
    name: &str,
    workspace: Option<&str>,
    registered: &[crate::models::DatabaseItem],
) -> Result<(), String> {
    release_sessions(conn, name, workspace, None, registered)
}

pub(crate) fn release_rejoined_sessions(
    conn: &rusqlite::Connection,
    name: &str,
    workspace: &str,
    generation: &str,
    registered: &[crate::models::DatabaseItem],
) -> Result<(), String> {
    release_sessions(conn, name, Some(workspace), Some(generation), registered)
}

fn release_sessions(
    conn: &rusqlite::Connection,
    name: &str,
    workspace: Option<&str>,
    generation: Option<&str>,
    registered: &[crate::models::DatabaseItem],
) -> Result<(), String> {
    let unambiguous = |alias: &str| {
        !registered.iter().any(|item| {
            item.name != name
                && (item.name == alias || item.name.strip_suffix(".db") == Some(alias))
        })
    };
    let stem = name.strip_suffix(".db").unwrap_or(name);
    let stem = unambiguous(stem).then_some(stem);
    let full = unambiguous(name).then_some(name);
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| e.to_string())?;
    let result = (|| {
        let source_version = uuid::Uuid::new_v4().to_string();
        let owned = if generation.is_some() {
            "(json_extract(metadata,'$.source.librarySourceId')=?3
                AND json_extract(metadata,'$.source.databaseName') IN (?1,?2)
                AND json_extract(metadata,'$.source.generation')=?4)"
        } else {
            "(?4 IS NULL AND (json_extract(metadata,'$.source.librarySourceId')=?3 OR
                (json_extract(metadata,'$.source.librarySourceId') IS NULL AND json_extract(metadata,'$.source.databaseName') IN (?1,?2))))"
        };
        let local =
            format!("{owned} AND coalesce(json_extract(metadata,'$.mode'),'shared')='local'");
        // 同源的其他本机副本共用 workspace，重配只释放旧代次的明确文档。
        for table in ["node_views", "migrations"] {
            conn.execute(
                &format!("DELETE FROM {table} WHERE workspace_id=?3 AND (?4 IS NULL OR document_id IN (
                    SELECT coalesce(json_extract(metadata,'$.source.contentDocumentId'),id) || ':' || ?4 FROM sessions WHERE {owned}
                    UNION ALL SELECT id FROM sessions WHERE {local}
                ))"),
                rusqlite::params![stem, full, workspace, generation],
            ).map_err(|e|e.to_string())?;
        }
        for table in ["updates", "resources", "input_drafts", "document_drafts"] {
            conn.execute(
                &format!("DELETE FROM {table} WHERE document_id IN (SELECT id FROM sessions WHERE {local})"),
                rusqlite::params![stem, full, workspace, generation],
            )
            .map_err(|e| e.to_string())?;
        }
        conn.execute(
            &format!("DELETE FROM entity_holds WHERE holder IN (SELECT 'document:' || id FROM sessions WHERE {local})"),
            rusqlite::params![stem, full, workspace, generation],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            &format!("DELETE FROM sessions WHERE {local}"),
            rusqlite::params![stem, full, workspace, generation],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            &format!("UPDATE sessions SET metadata=json_set(json_remove(metadata,'$.source'),'$.sourceVersion',?5) WHERE {owned}"),
            rusqlite::params![stem, full, workspace, generation, source_version],
        )
        .map_err(|e| e.to_string())?;
        let recovery_owned = owned.replace("metadata", "value");
        conn.execute(
            &format!("UPDATE settings SET value=json_set(json_remove(value,'$.source'),'$.sourceVersion',?5) WHERE key LIKE 'session-recovery:%' AND {recovery_owned}"),
            rusqlite::params![stem, full, workspace, generation, source_version],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })();
    conn.execute_batch(if result.is_ok() { "COMMIT" } else { "ROLLBACK" })
        .map_err(|e| e.to_string())?;
    result
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputDraft {
    document_id: String,
    local_source: Option<Value>,
    baseline_id: String,
    epoch: i64,
    view_id: String,
    node_id: String,
    field: String,
    value: String,
    revision: String,
    sequence: i64,
    base_value: Option<String>,
}
#[tauri::command]
pub fn collab_input_draft(app: AppHandle, payload: InputDraft) -> Result<(), String> {
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    let mut conn = session_store(&app)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    save_input_draft(&tx, payload)?;
    tx.commit().map_err(|e| e.to_string())
}
fn save_input_draft(conn: &rusqlite::Connection, payload: InputDraft) -> Result<(), String> {
    use rusqlite::OptionalExtension;
    for value in [
        &payload.document_id,
        &payload.view_id,
        &payload.node_id,
        &payload.field,
    ] {
        session_id(value)?;
    }
    if payload.value.len() > 8 * 1024 * 1024
        || payload.sequence < 1
        || payload.revision.len() > 256
        || payload
            .base_value
            .as_ref()
            .is_some_and(|value| value.len() > 8 * 1024 * 1024)
    {
        return Err("输入草稿超过容量".into());
    }
    let metadata: String = conn
        .query_row(
            "SELECT metadata FROM sessions WHERE id=?1",
            [&payload.document_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let metadata: Value = serde_json::from_str(&metadata).map_err(|e| e.to_string())?;
    if metadata["baselineId"] != payload.baseline_id || metadata["epoch"] != payload.epoch {
        return Err("输入草稿基线已变更".into());
    }
    if let Some(source) = &payload.local_source {
        cache_adoption::assert_local_binding(
            &metadata,
            &json!({"mode":"local","id":payload.document_id,"source":source}),
        )?;
    } else if metadata["mode"] == "local" {
        return Err("CONTENT_SOURCE_CONFLICT: 本机输入草稿缺少来源".into());
    }
    let workspace = metadata["source"]["librarySourceId"]
        .as_str()
        .unwrap_or("application");
    let previous: Option<(String,String,i64,i64,String,String)> = conn.query_row("SELECT document_id,baseline_id,epoch,sequence,value,revision FROM input_drafts WHERE view_id=?1 AND node_id=?2 AND field=?3",rusqlite::params![payload.view_id,payload.node_id,payload.field],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?,row.get(5)?))).optional().map_err(|e|e.to_string())?;
    if let Some((document, baseline, epoch, sequence, value, revision)) = previous {
        if document != payload.document_id
            || baseline != payload.baseline_id
            || epoch != payload.epoch
        {
            return Err("输入草稿不能更换来源".into());
        }
        if sequence > payload.sequence {
            return Ok(());
        }
        if sequence == payload.sequence {
            if value != payload.value || revision != payload.revision {
                return Err("输入草稿批次冲突".into());
            }
            save_input_base(conn, &payload)?;
            return Ok(());
        }
    }
    conn.execute("INSERT INTO input_drafts(workspace_id,document_id,baseline_id,epoch,view_id,node_id,field,value,revision,sequence,applied,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,0,?11) ON CONFLICT(view_id,node_id,field) DO UPDATE SET value=excluded.value,revision=excluded.revision,sequence=excluded.sequence,applied=0,updated_at=excluded.updated_at",rusqlite::params![workspace,payload.document_id,payload.baseline_id,payload.epoch,payload.view_id,payload.node_id,payload.field,payload.value,payload.revision,payload.sequence,chrono::Utc::now().timestamp_millis()]).map_err(|e|e.to_string())?;
    save_input_base(conn, &payload)?;
    Ok(())
}

fn save_input_base(conn: &rusqlite::Connection, payload: &InputDraft) -> Result<(), String> {
    use rusqlite::OptionalExtension;
    let Some(base) = &payload.base_value else {
        return Ok(());
    };
    let applied: i64 = conn
        .query_row(
            "SELECT applied FROM input_drafts WHERE view_id=?1 AND node_id=?2 AND field=?3",
            rusqlite::params![payload.view_id, payload.node_id, payload.field],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if applied != 0 {
        return Ok(());
    }
    let key = format!(
        "input-base:{:x}",
        Sha256::digest(
            serde_json::to_string(&json!([payload.view_id, payload.node_id, payload.field]))
                .map_err(|e| e.to_string())?
                .as_bytes()
        )
    );
    let previous: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key=?1", [&key], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(previous) = previous {
        let previous: Value = serde_json::from_str(&previous)
            .map_err(|_| "COLLAB_CACHE_CORRUPT: 源码输入基准损坏")?;
        if !previous["value"].is_string() || previous["sequence"].as_i64().is_none() {
            return Err("COLLAB_CACHE_CORRUPT: 源码输入基准无效".into());
        }
        if previous["sequence"] == payload.sequence && previous["value"] != *base {
            return Err("源码草稿基线冲突".into());
        }
    }
    conn.execute("INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",rusqlite::params![key,json!({"sequence":payload.sequence,"value":base}).to_string()]).map_err(|e|e.to_string())?;
    Ok(())
}
