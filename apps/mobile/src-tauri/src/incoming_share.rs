#![cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(dead_code))]
//! OS 系统分享统一接收管线（Android ACTION_SEND/ACTION_SEND_MULTIPLE、iOS Share Extension / tau:// / 外部打开）。
//!
//! 原生侧把分享的文本、URL、图片和文件写入临时批次目录的 `manifest.json` 并派发 `tau:incoming-share`；
//! 前端调用 `incoming_share_take` 取出批次（单篇合法 .md 直接交回既有 MarkdownImportScreen），
//! 落库附件时由 `incoming_share_commit_attachment` 直接复用 `resource_upload::store_owned_file`，
//! 保存或取消后由 `incoming_share_acknowledge` 确认并清理临时目录，避免缓存残留。

#[cfg(target_os = "ios")]
use std::collections::VecDeque;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
#[cfg(any(target_os = "ios", test))]
use std::time::SystemTime;
use std::time::{Duration, Instant};

use base64::Engine;
use regex::Regex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::incoming_file::IncomingFile;

mod lease;
use lease::DirectoryLease;

/// 普通附件体积上限（与 Android MainActivity / iOS Share Extension 一致）
pub(crate) const MAX_SHARE_FILE_BYTES: u64 = 50 * 1024 * 1024;
const MAX_MARKDOWN_HANDOFF_BYTES: u64 = 5 * 1024 * 1024;
const MAX_THUMBNAIL_SOURCE_BYTES: u64 = 24 * 1024 * 1024;
const MAX_AI_RAW_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
fn share_limit(name: &str) -> u64 {
    if name.to_ascii_lowercase().ends_with(".pdf") {
        #[cfg(native_pdf)]
        if crate::database::pdf_available() {
            return 2 * 1024 * 1024 * 1024;
        }
    }
    MAX_SHARE_FILE_BYTES
}
const MAX_SHARE_IMAGES: usize = 9;
const MAX_SHARE_FILES: usize = 5;
const MAX_STAGED_BATCHES: usize = 4;
const STAGED_BATCH_TTL: Duration = Duration::from_secs(60 * 60);
const MAX_MANIFEST_BYTES: u64 = 2 * 1024 * 1024;
const MAX_DECODED_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MARKDOWN_EXTENSIONS: [&str; 5] = ["md", "markdown", "mdown", "mkd", "mkdn"];
#[cfg(target_os = "ios")]
const IOS_APP_GROUP_ID: &str = "group.com.txiong.tau-mobile";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RawShareFile {
    file_name: String,
    #[serde(default)]
    mime_type: String,
    local_path: String,
    #[serde(default)]
    size: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawShareManifest {
    #[serde(default)]
    source_app: Option<String>,
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    files: Vec<RawShareFile>,
    #[serde(default)]
    truncated_count: usize,
    #[serde(default)]
    failed_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IncomingShareAttachment {
    pub id: String,
    pub file_name: String,
    pub mime_type: String,
    pub size: u64,
    /// "image" | "file"
    pub kind: String,
    pub oversized: bool,
    pub book_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IncomingShareBatch {
    pub batch_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub attachments: Vec<IncomingShareAttachment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub markdown_handoff: Option<IncomingFile>,
    pub truncated_count: usize,
    pub failed_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommittedShareAttachment {
    pub url: String,
    pub file_name: String,
    pub file_size: u64,
    pub mime_type: String,
    pub is_local: bool,
}

#[derive(Debug)]
struct StagedFile {
    path: PathBuf,
    file_name: String,
    mime_type: String,
    size: u64,
    oversized: bool,
    is_image: bool,
    committed: tokio::sync::Mutex<Option<CommittedShareAttachment>>,
}

impl StagedFile {
    async fn commit_once(
        &self,
        upload: impl std::future::Future<Output = Result<CommittedShareAttachment, String>>,
    ) -> Result<CommittedShareAttachment, String> {
        let mut committed = self.committed.lock().await;
        if let Some(result) = committed.as_ref() {
            return Ok(result.clone());
        }
        let result = upload.await?;
        *committed = Some(result.clone());
        Ok(result)
    }
}

#[derive(Debug)]
struct StagedBatch {
    dir: Option<PathBuf>,
    files: HashMap<String, StagedFile>,
    created_at: Instant,
    lease: Mutex<Option<Arc<DirectoryLease>>>,
    cleanup_on_drop: AtomicBool,
}

impl StagedBatch {
    fn read_lease(&self) -> Result<Option<Arc<DirectoryLease>>, String> {
        let mut lease = self
            .lease
            .lock()
            .map_err(|_| "INCOMING_SHARE_READ_FAILED: lease state poisoned".to_string())?;
        if lease.is_none() {
            if let Some(dir) = &self.dir {
                *lease = Some(Arc::new(
                    DirectoryLease::acquire(dir)
                        .map_err(|e| format!("INCOMING_SHARE_READ_FAILED: {e}"))?,
                ));
            }
        }
        Ok(lease.clone())
    }

    fn release_lease(&self) {
        if let Ok(mut lease) = self.lease.lock() {
            *lease = None;
        }
    }

    fn discard(&self) {
        self.cleanup_on_drop.store(true, Ordering::Release);
    }
}

impl Drop for StagedBatch {
    fn drop(&mut self) {
        if !self.cleanup_on_drop.load(Ordering::Acquire) {
            return;
        }
        if let Some(dir) = &self.dir {
            if let Err(error) = fs::remove_dir_all(dir) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    crate::logger::warn("[incoming-share] 暂存目录清理失败".to_string());
                }
            }
        }
    }
}

#[derive(Default)]
pub struct StagedShareBatches {
    batches: Mutex<HashMap<String, Arc<StagedBatch>>>,
    delivery: tokio::sync::Mutex<Option<ShareDelivery>>,
    retired_consumers: Mutex<HashSet<String>>,
}

impl StagedShareBatches {
    fn can_claim(&self, claim_id: &str) -> Result<bool, String> {
        Ok(!self
            .retired_consumers
            .lock()
            .map_err(|_| "INCOMING_SHARE_READ_FAILED: consumer state poisoned".to_string())?
            .contains(claim_id))
    }

    fn retire(&self, claim_id: String) -> Result<(), String> {
        self.retired_consumers
            .lock()
            .map_err(|_| "INCOMING_SHARE_READ_FAILED: consumer state poisoned".to_string())?
            .insert(claim_id);
        Ok(())
    }
}

struct ShareDelivery {
    batch: IncomingShareBatch,
    claim_id: Option<String>,
}

impl ShareDelivery {
    fn claim(&mut self, claim_id: String) -> IncomingShareTakeResult {
        self.claim_id = Some(claim_id);
        IncomingShareTakeResult::Batch {
            batch: self.batch.clone(),
        }
    }

    fn owns(&self, batch_id: &str, claim_id: &str) -> bool {
        self.batch.batch_id == batch_id && self.claim_id.as_deref() == Some(claim_id)
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum IncomingShareTakeResult {
    Batch { batch: IncomingShareBatch },
    Skipped { error: String },
    Empty,
}

#[cfg(target_os = "ios")]
#[derive(Debug)]
enum PendingIosShare {
    ManifestPath(PathBuf),
    Failed(String),
}

#[cfg(target_os = "ios")]
#[derive(Default)]
struct IosShareQueue {
    items: VecDeque<PendingIosShare>,
    claimed: HashSet<PathBuf>,
}

#[cfg(target_os = "ios")]
#[derive(Default)]
pub struct PendingIncomingShare(Mutex<IosShareQueue>);

fn trim_non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn is_valid_batch_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_http_url(candidate: &str) -> bool {
    url::Url::parse(candidate)
        .map(|parsed| matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some())
        .unwrap_or(false)
}

fn trim_trailing_url_punctuation(raw: &str) -> &str {
    raw.trim_end_matches(|ch: char| {
        matches!(
            ch,
            '.' | ','
                | ';'
                | ':'
                | '!'
                | '?'
                | ')'
                | ']'
                | '}'
                | '"'
                | '\''
                | '。'
                | '，'
                | '；'
                | '：'
                | '！'
                | '？'
                | '）'
                | '】'
                | '」'
                | '》'
                | '、'
        )
    })
}

/// 从分享文本与标题中提取首个有效 http(s) URL，并将剩余单行标题归入 subject，避免浏览器/微信混排文本丢失标题。
fn normalize_text_and_url(
    subject: Option<String>,
    text: Option<String>,
    url: Option<String>,
) -> (Option<String>, Option<String>, Option<String>) {
    let mut subject = trim_non_empty(subject);
    let text = trim_non_empty(text);
    let explicit_url = trim_non_empty(url).filter(|u| is_http_url(u));

    if let Some(u) = explicit_url {
        let cleaned_text = text.filter(|t| t != &u);
        return (subject, cleaned_text, Some(u));
    }

    let Some(raw_text) = text else {
        return (subject, None, None);
    };

    let url_re = Regex::new(r"https?://[^\s<>]+").expect("valid URL regex");
    let Some(matched) = url_re.find(&raw_text) else {
        return (subject, Some(raw_text), None);
    };

    let candidate = trim_trailing_url_punctuation(matched.as_str());
    if !is_http_url(candidate) {
        return (subject, Some(raw_text), None);
    }

    let before = raw_text[..matched.start()].trim();
    let after = raw_text[matched.end()..].trim();
    let remainder = [before, after]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string();

    if remainder.is_empty() {
        return (subject, None, Some(candidate.to_string()));
    }

    if subject.is_none() && !remainder.contains('\n') && remainder.chars().count() <= 100 {
        subject = Some(remainder);
        return (subject, None, Some(candidate.to_string()));
    }

    (subject, Some(remainder), Some(candidate.to_string()))
}

fn extension_lower(file_name: &str) -> String {
    Path::new(file_name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn is_image_attachment(file_name: &str, mime_type: &str) -> bool {
    let mime = mime_type.trim().to_ascii_lowercase();
    if mime.starts_with("image/") {
        return true;
    }
    matches!(
        extension_lower(file_name).as_str(),
        "jpg" | "jpeg" | "png" | "webp" | "gif" | "heic" | "heif" | "bmp"
    )
}

fn infer_mime_type(file_name: &str, raw_mime: &str) -> String {
    let trimmed = raw_mime.trim();
    if !trimmed.is_empty() && trimmed != "*/*" {
        return trimmed.to_string();
    }
    match extension_lower(file_name).as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "heic" => "image/heic",
        "pdf" => "application/pdf",
        "md" | "markdown" | "mdown" | "mkd" | "mkdn" => "text/markdown",
        "txt" => "text/plain",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
    .to_string()
}

fn is_markdown_file(file_name: &str) -> bool {
    MARKDOWN_EXTENSIONS.contains(&extension_lower(file_name).as_str())
}

fn try_read_markdown_handoff(path: &Path, file_name: &str, size: u64) -> Option<IncomingFile> {
    if !is_markdown_file(file_name) || size > MAX_MARKDOWN_HANDOFF_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let title = Path::new(file_name)
        .file_stem()
        .map(|s| s.to_string_lossy().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "未命名".to_string());
    Some(IncomingFile {
        title,
        markdown: text.trim_start_matches('\u{feff}').to_string(),
    })
}

fn decode_share_image(path: &Path) -> image::ImageResult<image::DynamicImage> {
    let reader = image::ImageReader::open(path)?.with_guessed_format()?;
    let (width, height) = reader.into_dimensions()?;
    if u64::from(width) * u64::from(height) > MAX_DECODED_IMAGE_BYTES / 4 {
        return Err(image::ImageError::Limits(
            image::error::LimitError::from_kind(image::error::LimitErrorKind::InsufficientMemory),
        ));
    }
    let mut reader = image::ImageReader::open(path)?.with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(MAX_DECODED_IMAGE_BYTES);
    reader.limits(limits);
    reader.decode()
}

fn build_image_thumbnail_data_url(path: &Path, size: u64) -> Option<String> {
    if size == 0 || size > MAX_THUMBNAIL_SOURCE_BYTES {
        return None;
    }
    let decoded = decode_share_image(path).ok()?;
    let thumb = decoded.thumbnail(240, 240).to_rgb8();
    let mut out = Cursor::new(Vec::new());
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 78);
    encoder.encode_image(&thumb).ok()?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(out.into_inner());
    Some(format!("data:image/jpeg;base64,{encoded}"))
}

fn encode_image_for_ai(path: &Path, mime_type: &str, size: u64) -> Result<String, String> {
    let decoded = decode_share_image(path);
    if matches!(decoded, Err(image::ImageError::Limits(_))) {
        return Err("SHARE_IMAGE_TOO_LARGE: 图片像素尺寸超出识图内存预算".to_string());
    }
    if let Ok(decoded) = decoded {
        let resized = decoded.thumbnail(1280, 1280).to_rgb8();
        let mut out = Cursor::new(Vec::new());
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85);
        encoder
            .encode_image(&resized)
            .map_err(|e| format!("SHARE_IMAGE_ENCODE_FAILED: {e}"))?;
        let encoded = base64::engine::general_purpose::STANDARD.encode(out.into_inner());
        return Ok(format!("data:image/jpeg;base64,{encoded}"));
    }
    if size > MAX_AI_RAW_IMAGE_BYTES {
        return Err("SHARE_IMAGE_TOO_LARGE: 图片过大，无法直接发给 AI".to_string());
    }
    let bytes = fs::read(path).map_err(|e| format!("SHARE_IMAGE_READ_FAILED: {e}"))?;
    let mime = if mime_type.starts_with("image/") {
        mime_type
    } else {
        "image/jpeg"
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{mime};base64,{encoded}"))
}

fn resolve_contained_file(batch_dir: &Path, local_path: &str) -> Option<PathBuf> {
    let canonical_dir = fs::canonicalize(batch_dir).ok()?;
    let candidate = Path::new(local_path);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        batch_dir.join(candidate)
    };
    let canonical_file = fs::canonicalize(joined).ok()?;
    if canonical_file.starts_with(&canonical_dir) && canonical_file.is_file() {
        Some(canonical_file)
    } else {
        None
    }
}

fn build_batch_from_manifest(
    manifest: RawShareManifest,
    batch_dir: Option<PathBuf>,
) -> Result<(IncomingShareBatch, Option<StagedBatch>), String> {
    let (subject, mut text, url) =
        normalize_text_and_url(manifest.subject, manifest.text, manifest.url);
    let source_app = trim_non_empty(manifest.source_app);

    let mut staged_files = HashMap::new();
    let mut attachments = Vec::new();
    let mut truncated_count = manifest.truncated_count;
    let mut failed_count = manifest.failed_count;
    let mut image_count = 0usize;
    let mut file_count = 0usize;

    if let Some(ref dir) = batch_dir {
        for raw in manifest.files {
            let Some(path) = resolve_contained_file(dir, &raw.local_path) else {
                failed_count += 1;
                continue;
            };
            let actual_size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            let reported_size = raw.size.unwrap_or(actual_size).max(actual_size);
            let file_name = if raw.file_name.trim().is_empty() {
                path.file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "未命名文件".to_string())
            } else {
                raw.file_name.trim().to_string()
            };
            let mime_type = infer_mime_type(&file_name, &raw.mime_type);
            let is_image = is_image_attachment(&file_name, &mime_type);
            if is_image {
                if image_count >= MAX_SHARE_IMAGES {
                    truncated_count += 1;
                    continue;
                }
                image_count += 1;
            } else {
                if file_count >= MAX_SHARE_FILES {
                    truncated_count += 1;
                    continue;
                }
                file_count += 1;
            }
            let oversized = reported_size > MAX_SHARE_FILE_BYTES;
            let id = format!("att-{}", attachments.len());
            let preview_data_url = if is_image && !oversized {
                build_image_thumbnail_data_url(&path, actual_size)
            } else {
                None
            };
            attachments.push(IncomingShareAttachment {
                id: id.clone(),
                file_name: file_name.clone(),
                mime_type: mime_type.clone(),
                size: reported_size,
                kind: if is_image { "image" } else { "file" }.to_string(),
                oversized,
                book_only: oversized && reported_size <= share_limit(&file_name) && actual_size > 0,
                preview_data_url,
            });
            staged_files.insert(
                id,
                StagedFile {
                    path,
                    file_name,
                    mime_type,
                    size: reported_size,
                    oversized,
                    is_image,
                    committed: tokio::sync::Mutex::new(None),
                },
            );
        }
    }

    // 单篇合法 Markdown 文件且无额外正文/URL 时，沿用既有 MarkdownImportScreen 暖纸全文预览
    let markdown_handoff =
        if text.is_none() && url.is_none() && attachments.len() == 1 && !attachments[0].oversized {
            staged_files
                .get(&attachments[0].id)
                .and_then(|f| try_read_markdown_handoff(&f.path, &f.file_name, f.size))
        } else {
            None
        };

    let batch_id = uuid::Uuid::new_v4().to_string();

    if markdown_handoff.is_some() {
        return Ok((
            IncomingShareBatch {
                batch_id,
                source_app,
                subject,
                text: None,
                url: None,
                attachments: Vec::new(),
                markdown_handoff,
                truncated_count: 0,
                failed_count,
            },
            Some(StagedBatch {
                dir: batch_dir,
                files: staged_files,
                created_at: Instant::now(),
                lease: Mutex::new(None),
                cleanup_on_drop: AtomicBool::new(false),
            }),
        ));
    }

    if text.is_none() && url.is_none() && attachments.is_empty() {
        text = subject.clone();
    }
    if text.is_none() && url.is_none() && attachments.is_empty() {
        if let Some(dir) = batch_dir {
            let _ = fs::remove_dir_all(dir);
        }
        return Err(if failed_count > 0 {
            "INCOMING_SHARE_READ_FAILED: 分享内容无法读取，请从来源应用重新分享".to_string()
        } else {
            "INCOMING_SHARE_EMPTY: 分享内容为空".to_string()
        });
    }

    let staged = StagedBatch {
        dir: batch_dir,
        files: staged_files,
        created_at: Instant::now(),
        lease: Mutex::new(None),
        cleanup_on_drop: AtomicBool::new(false),
    };
    Ok((
        IncomingShareBatch {
            batch_id,
            source_app,
            subject,
            text,
            url,
            attachments,
            markdown_handoff: None,
            truncated_count,
            failed_count,
        },
        Some(staged),
    ))
}

fn load_batch_from_manifest_path(
    manifest_path: &Path,
) -> Result<(IncomingShareBatch, Option<StagedBatch>), String> {
    let batch_dir = manifest_path.parent().map(Path::to_path_buf);
    let lease = batch_dir
        .as_deref()
        .map(DirectoryLease::acquire)
        .transpose()
        .map_err(|e| format!("INCOMING_SHARE_READ_FAILED: {e}"))?;
    let raw_bytes = (|| -> std::io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        fs::File::open(manifest_path)?
            .take(MAX_MANIFEST_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_MANIFEST_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "分享清单过大",
            ));
        }
        Ok(bytes)
    })()
    .map_err(|e| {
        if let Some(ref dir) = batch_dir {
            let _ = fs::remove_dir_all(dir);
        }
        format!("INCOMING_SHARE_READ_FAILED: {e}")
    })?;
    let manifest: RawShareManifest = serde_json::from_slice(&raw_bytes).map_err(|e| {
        if let Some(ref dir) = batch_dir {
            let _ = fs::remove_dir_all(dir);
        }
        format!("INCOMING_SHARE_INVALID: {e}")
    })?;
    let (batch, mut staged) = build_batch_from_manifest(manifest, batch_dir)?;
    if let Some(staged) = &mut staged {
        *staged
            .lease
            .get_mut()
            .map_err(|_| "INCOMING_SHARE_READ_FAILED: lease state poisoned".to_string())? =
            lease.map(Arc::new);
    }
    Ok((batch, staged))
}

fn prune_and_insert_batch(
    store: &mut HashMap<String, Arc<StagedBatch>>,
    batch_id: String,
    staged: StagedBatch,
) {
    let now = Instant::now();
    let expired: Vec<String> = store
        .iter()
        .filter(|(_, batch)| now.duration_since(batch.created_at) > STAGED_BATCH_TTL)
        .map(|(id, _)| id.clone())
        .collect();
    for id in expired {
        if let Some(batch) = store.remove(&id) {
            batch.discard();
        }
    }
    while store.len() >= MAX_STAGED_BATCHES {
        let oldest = store
            .iter()
            .min_by_key(|(_, batch)| batch.created_at)
            .map(|(id, _)| id.clone());
        let Some(oldest_id) = oldest else {
            break;
        };
        if let Some(batch) = store.remove(&oldest_id) {
            batch.discard();
        }
    }
    store.insert(batch_id, Arc::new(staged));
}

#[cfg(any(target_os = "ios", test))]
fn prune_share_directories(root: &Path, protected: &HashSet<PathBuf>, now: SystemTime) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if protected.contains(&path) || !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let expired = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > STAGED_BATCH_TTL);
        if expired {
            if let Ok(Some(_lease)) = DirectoryLease::try_acquire(&path) {
                let _ = fs::remove_dir_all(path);
            }
        }
    }
}

#[cfg(target_os = "ios")]
fn ios_app_group_dir() -> Option<PathBuf> {
    use objc2::{class, msg_send, runtime::AnyObject};
    let group = std::ffi::CString::new(IOS_APP_GROUP_ID).ok()?;
    unsafe {
        let manager: *mut AnyObject = msg_send![class!(NSFileManager), defaultManager];
        if manager.is_null() {
            return None;
        }
        let ns_group: *mut AnyObject =
            msg_send![class!(NSString), stringWithUTF8String: group.as_ptr()];
        let url: *mut AnyObject =
            msg_send![manager, containerURLForSecurityApplicationGroupIdentifier: ns_group];
        if url.is_null() {
            return None;
        }
        let path_ns: *mut AnyObject = msg_send![url, path];
        if path_ns.is_null() {
            return None;
        }
        let cstr: *const std::os::raw::c_char = msg_send![path_ns, UTF8String];
        if cstr.is_null() {
            return None;
        }
        let path_str = std::ffi::CStr::from_ptr(cstr).to_str().ok()?;
        Some(PathBuf::from(path_str))
    }
}

#[cfg(any(target_os = "ios", test))]
fn copy_incoming_to_batch(source: &Path, batch_dir: &Path) -> Result<(PathBuf, u64), String> {
    fs::create_dir_all(batch_dir).map_err(|e| e.to_string())?;
    let file_name = source
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "未命名文件".to_string());
    let target = batch_dir.join(format!("{}_{file_name}", uuid::Uuid::new_v4()));
    let meta_len = fs::metadata(source).map_err(|e| e.to_string())?.len();
    let limit = share_limit(&file_name);
    let size = if meta_len <= limit {
        let mut input = fs::File::open(source).map_err(|e| e.to_string())?;
        let mut output = fs::File::create(&target).map_err(|e| e.to_string())?;
        let copied =
            std::io::copy(&mut (&mut input).take(limit), &mut output).map_err(|e| e.to_string())?;
        let extra = input.read(&mut [0u8; 1]).map_err(|e| e.to_string())? as u64;
        if extra > 0 {
            output.set_len(0).map_err(|e| e.to_string())?;
        }
        meta_len.max(copied + extra)
    } else {
        fs::write(&target, []).map_err(|e| e.to_string())?;
        meta_len
    };
    Ok((target, size))
}

#[cfg(target_os = "ios")]
fn publish_ios_manifest(
    app: &AppHandle,
    batch_dir: &Path,
    manifest: &RawShareManifest,
) -> Result<(), String> {
    let data = serde_json::to_vec(manifest).map_err(|e| e.to_string())?;
    if data.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("分享清单过大".to_string());
    }
    let temporary = batch_dir.join("manifest.tmp");
    fs::write(&temporary, data).map_err(|e| e.to_string())?;
    let target = batch_dir.join("manifest.json");
    fs::rename(temporary, &target).map_err(|e| e.to_string())?;
    store_ios_pending_and_notify(app, PendingIosShare::ManifestPath(target));
    Ok(())
}

/// 原地打开关闭后，系统交付 Inbox 副本；这里只接受该自有目录，绝不从字符串重建授权。
#[cfg(target_os = "ios")]
pub fn receive_ios_opened(app: &AppHandle, urls: &[url::Url]) {
    let share_url = urls
        .iter()
        .find(|u| u.scheme().eq_ignore_ascii_case("tau") && u.host_str() == Some("share"));
    let direct_manifest = if let Some(share_url) = share_url {
        let params: HashMap<String, String> = share_url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        if let Some(batch_id) = params.get("id") {
            if !is_valid_batch_id(batch_id) {
                return;
            }
            let Some(group_dir) = ios_app_group_dir() else {
                return;
            };
            let path = group_dir
                .join("IncomingShare")
                .join(batch_id)
                .join("manifest.json");
            if path.is_file() {
                store_ios_pending_and_notify(app, PendingIosShare::ManifestPath(path));
            }
            return;
        }
        Some(RawShareManifest {
            source_app: params.get("source").cloned(),
            subject: params.get("title").cloned(),
            text: params.get("text").cloned(),
            url: params.get("url").cloned(),
            ..Default::default()
        })
    } else {
        None
    };
    let paths: Vec<PathBuf> = urls
        .iter()
        .filter(|u| u.scheme() == "file")
        .filter_map(|u| u.to_file_path().ok())
        .collect();
    if direct_manifest.is_none() && paths.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = (|| {
            let batch_dir = app
                .path()
                .app_cache_dir()
                .map_err(|e| e.to_string())?
                .join("incoming-share")
                .join(format!("open-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&batch_dir).map_err(|e| e.to_string())?;
            let _lease = DirectoryLease::acquire(&batch_dir).map_err(|e| e.to_string())?;
            let mut manifest = direct_manifest.unwrap_or_else(|| RawShareManifest {
                truncated_count: paths
                    .len()
                    .saturating_sub(MAX_SHARE_IMAGES + MAX_SHARE_FILES),
                ..Default::default()
            });
            let inbox = app
                .path()
                .document_dir()
                .map_err(|e| e.to_string())?
                .join("Inbox");
            for path in paths.into_iter().take(MAX_SHARE_IMAGES + MAX_SHARE_FILES) {
                let Some(source) = resolve_contained_file(&inbox, &path.to_string_lossy()) else {
                    manifest.failed_count += 1;
                    continue;
                };
                match copy_incoming_to_batch(&source, &batch_dir) {
                    Ok((copied, size)) => {
                        let file_name = source
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_default();
                        manifest.files.push(RawShareFile {
                            mime_type: infer_mime_type(&file_name, ""),
                            file_name,
                            local_path: copied
                                .strip_prefix(&batch_dir)
                                .map_err(|_| "invalid owned copy path".to_string())?
                                .to_string_lossy()
                                .into_owned(),
                            size: Some(size),
                        });
                        if let Err(error) = fs::remove_file(&source) {
                            crate::logger::warn(format!(
                                "[incoming-share] Inbox 副本清理失败: {}",
                                error.kind()
                            ));
                        }
                    }
                    Err(_) => manifest.failed_count += 1,
                }
            }
            if let Err(error) = publish_ios_manifest(&app, &batch_dir, &manifest) {
                let _ = fs::remove_dir_all(batch_dir);
                return Err(error);
            }
            Ok::<(), String>(())
        })();
        if let Err(error) = result {
            crate::logger::warn(format!("[incoming-share] 文件暂存失败: {error}"));
            store_ios_pending_and_notify(
                &app,
                PendingIosShare::Failed(
                    "INCOMING_SHARE_READ_FAILED: 无法暂存分享内容，请重试".to_string(),
                ),
            );
        }
    });
}

#[cfg(target_os = "ios")]
fn store_ios_pending_and_notify(app: &AppHandle, item: PendingIosShare) {
    let state = app.state::<PendingIncomingShare>();
    if let Ok(mut guard) = state.0.lock() {
        if let PendingIosShare::ManifestPath(path) = &item {
            if path.parent().is_some_and(|dir| guard.claimed.contains(dir))
                || guard.items.iter().any(|queued| matches!(queued, PendingIosShare::ManifestPath(other) if other == path)) {
                return;
            }
        }
        guard.items.push_back(item);
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.dispatchEvent(new Event('tau:incoming-share'))");
    }
}

#[cfg(target_os = "ios")]
fn take_ios_pending(app: &AppHandle) -> Result<Option<PendingIosShare>, String> {
    let state = app.state::<PendingIncomingShare>();
    let mut queue = state
        .0
        .lock()
        .map_err(|_| "INCOMING_SHARE_READ_FAILED: pending state poisoned".to_string())?;
    queue.claimed.retain(|path| path.exists());
    let mut roots = vec![app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("incoming-share")];
    if let Some(group) = ios_app_group_dir() {
        roots.push(group.join("IncomingShare"));
    }
    let protected = queue.claimed.clone();
    for root in &roots {
        prune_share_directories(root, &protected, SystemTime::now());
    }
    if queue.items.is_empty() {
        let mut pending = Vec::new();
        for root in roots {
            if let Ok(entries) = fs::read_dir(root) {
                for entry in entries.flatten() {
                    let dir = entry.path();
                    if entry.file_type().is_ok_and(|kind| kind.is_dir())
                        && !queue.claimed.contains(&dir)
                        && dir.join("manifest.json").is_file()
                    {
                        pending.push((
                            entry.metadata().and_then(|m| m.modified()).ok(),
                            dir.join("manifest.json"),
                        ));
                    }
                }
            }
        }
        pending.sort();
        queue.items.extend(
            pending
                .into_iter()
                .map(|(_, path)| PendingIosShare::ManifestPath(path)),
        );
    }
    let item = queue.items.pop_front();
    if let Some(PendingIosShare::ManifestPath(path)) = &item {
        if let Some(dir) = path.parent() {
            queue.claimed.insert(dir.to_path_buf());
        }
    }
    Ok(item)
}

#[cfg(target_os = "android")]
async fn take_android_manifest_path(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    use jni::objects::JString;

    let Some(window) = app.get_webview_window("main") else {
        return Ok(None);
    };
    let (sender, receiver) = tokio::sync::oneshot::channel::<Option<String>>();
    window
        .with_webview(move |webview| {
            webview.jni_handle().exec(move |env, activity, _webview| {
                let path = env
                    .call_method(activity, "takeIncomingShare", "()Ljava/lang/String;", &[])
                    .and_then(|value| value.l())
                    .inspect_err(|_| {
                        let _ = env.exception_clear();
                    })
                    .ok()
                    .filter(|object| !object.is_null())
                    .and_then(|object| {
                        env.get_string(&JString::from(object))
                            .ok()
                            .map(String::from)
                    });
                let _ = sender.send(path);
            });
        })
        .map_err(|e| format!("INCOMING_SHARE_READ_FAILED: {e}"))?;
    let path = receiver
        .await
        .map_err(|e| format!("INCOMING_SHARE_READ_FAILED: {e}"))?;
    Ok(path.map(PathBuf::from))
}

#[tauri::command]
pub async fn incoming_share_take(
    app: AppHandle,
    claim_id: String,
) -> Result<IncomingShareTakeResult, String> {
    if !is_valid_batch_id(&claim_id) {
        return Err("INCOMING_SHARE_INVALID: invalid claim id".to_string());
    }
    let store = app.state::<StagedShareBatches>();
    // 领取、重投和确认共用串行锁，读取中的批次也不会被另一个消费者越过。
    let mut delivery = store.delivery.lock().await;
    if !store.can_claim(&claim_id)? {
        return Ok(IncomingShareTakeResult::Empty);
    }
    {
        let mut batches = store
            .batches
            .lock()
            .map_err(|_| "INCOMING_SHARE_READ_FAILED: staged store poisoned".to_string())?;
        expire_released_delivery(&mut delivery, &mut batches, Instant::now());
    }
    if let Some(active) = delivery.as_mut() {
        let mut batches = store
            .batches
            .lock()
            .map_err(|_| "INCOMING_SHARE_READ_FAILED: staged store poisoned".to_string())?;
        let id = active.batch.batch_id.clone();
        if let Some(staged) = batches.get(&id) {
            if let Err(error) = staged.read_lease() {
                batches.remove(&id);
                *delivery = None;
                return Ok(IncomingShareTakeResult::Skipped { error });
            }
        }
        return Ok(active.claim(claim_id));
    }
    #[cfg(target_os = "android")]
    let loaded = {
        let Some(manifest_path) = take_android_manifest_path(&app).await? else {
            return Ok(IncomingShareTakeResult::Empty);
        };
        tauri::async_runtime::spawn_blocking(move || load_batch_from_manifest_path(&manifest_path))
            .await
            .map_err(|e| format!("INCOMING_SHARE_READ_FAILED: {e}"))?
    };
    #[cfg(target_os = "ios")]
    let loaded = {
        let Some(pending) = take_ios_pending(&app)? else {
            return Ok(IncomingShareTakeResult::Empty);
        };
        tauri::async_runtime::spawn_blocking(move || match pending {
            PendingIosShare::ManifestPath(path) => load_batch_from_manifest_path(&path),
            PendingIosShare::Failed(error) => Err(error),
        })
        .await
        .map_err(|e| format!("INCOMING_SHARE_READ_FAILED: {e}"))?
    };
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        return Ok(IncomingShareTakeResult::Empty);
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        // 已消费的坏清单可跳过；IPC/调度错误仍通过 Result 返回，前端不能盲目重试。
        let (batch, staged) = match loaded {
            Ok(loaded) => loaded,
            Err(error) => return Ok(IncomingShareTakeResult::Skipped { error }),
        };
        if let Some(staged) = staged {
            let mut guard = store
                .batches
                .lock()
                .map_err(|_| "INCOMING_SHARE_READ_FAILED: staged store poisoned".to_string())?;
            prune_and_insert_batch(&mut guard, batch.batch_id.clone(), staged);
        }
        let mut active = ShareDelivery {
            batch,
            claim_id: None,
        };
        let result = if store.can_claim(&claim_id)? {
            active.claim(claim_id)
        } else {
            if let Some(staged) = store
                .batches
                .lock()
                .map_err(|_| "INCOMING_SHARE_READ_FAILED: staged store poisoned".to_string())?
                .get(&active.batch.batch_id)
            {
                staged.release_lease();
            }
            IncomingShareTakeResult::Empty
        };
        *delivery = Some(active);
        Ok(result)
    }
}

#[tauri::command]
pub async fn incoming_share_release(app: AppHandle, claim_id: String) -> Result<(), String> {
    if !is_valid_batch_id(&claim_id) {
        return Err("INCOMING_SHARE_INVALID: invalid claim id".to_string());
    }
    let store = app.state::<StagedShareBatches>();
    // 先使消费者失效，覆盖领取尚未进入串行锁或仍在解码的时序。
    store.retire(claim_id.clone())?;
    let mut delivery = store.delivery.lock().await;
    if let Some(active) = delivery.as_mut() {
        if active.claim_id.as_deref() == Some(&claim_id) {
            active.claim_id = None;
        }
        if active.claim_id.is_none() {
            if let Some(staged) = store
                .batches
                .lock()
                .map_err(|_| "INCOMING_SHARE_READ_FAILED: staged store poisoned".to_string())?
                .get(&active.batch.batch_id)
            {
                staged.release_lease();
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn incoming_share_acknowledge(
    app: AppHandle,
    batch_id: String,
    claim_id: String,
) -> Result<(), String> {
    let store = app.state::<StagedShareBatches>();
    let mut delivery = store.delivery.lock().await;
    let mut batches = store
        .batches
        .lock()
        .map_err(|_| "INCOMING_SHARE_DISCARD_FAILED: staged store poisoned".to_string())?;
    acknowledge_delivery(&mut delivery, &mut batches, &batch_id, &claim_id)
}

fn expire_released_delivery(
    delivery: &mut Option<ShareDelivery>,
    batches: &mut HashMap<String, Arc<StagedBatch>>,
    now: Instant,
) {
    let Some(active) = delivery.as_ref() else {
        return;
    };
    let id = &active.batch.batch_id;
    if active.claim_id.is_none()
        && batches
            .get(id)
            .is_some_and(|batch| now.duration_since(batch.created_at) > STAGED_BATCH_TTL)
    {
        if let Some(batch) = batches.remove(id) {
            batch.discard();
        }
        *delivery = None;
    }
}

fn acknowledge_delivery(
    delivery: &mut Option<ShareDelivery>,
    batches: &mut HashMap<String, Arc<StagedBatch>>,
    batch_id: &str,
    claim_id: &str,
) -> Result<(), String> {
    let Some(active) = delivery
        .as_ref()
        .filter(|active| active.batch.batch_id == batch_id)
    else {
        return Ok(());
    };
    if !active.owns(batch_id, claim_id) {
        return Err("INCOMING_SHARE_STALE_CLAIM: 批次已由新的接收窗口领取".to_string());
    }
    if let Some(batch) = batches.remove(batch_id) {
        batch.discard();
    }
    *delivery = None;
    Ok(())
}

fn staged_attachment_batch(app: &AppHandle, batch_id: &str) -> Result<Arc<StagedBatch>, String> {
    let batch = {
        let store = app.state::<StagedShareBatches>();
        let guard = store
            .batches
            .lock()
            .map_err(|_| "INCOMING_SHARE_COMMIT_FAILED: staged store poisoned".to_string())?;
        guard
            .get(batch_id)
            .cloned()
            .ok_or_else(|| "INCOMING_SHARE_NOT_FOUND: 分享附件已过期或不存在".to_string())?
    };
    Ok(batch)
}

// 电子书解析只读取本次共享的暂存原件，不能触发图床上传。
#[cfg(native_pdf)]
#[tauri::command]
pub async fn incoming_share_pdf(
    app: AppHandle,
    window: tauri::WebviewWindow,
    batch_id: String,
    attachment_id: String,
    context: crate::database::DatabaseCommandContext,
) -> Result<String, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let batch = staged_attachment_batch(&app, &batch_id)?;
    let _read_lease = batch.read_lease()?;
    let file = batch
        .files
        .get(&attachment_id)
        .ok_or_else(|| "INCOMING_SHARE_NOT_FOUND: 分享附件已过期或不存在".to_string())?;

    if !file.file_name.to_ascii_lowercase().ends_with(".pdf")
        || file.size > share_limit(&file.file_name)
        || file.size == 0
    {
        return Err("PDF_INVALID".into());
    }
    let scope = crate::library_resources::ResourceScope {
        expected_database_name: context.database,
        expected_generation: context.generation,
        expected_source_id: None,
    };
    crate::library_resources::import_owned_file(&app, scope, &file.path).await
}

#[tauri::command]
pub async fn incoming_share_read_book(
    app: AppHandle,
    batch_id: String,
    attachment_id: String,
) -> Result<tauri::ipc::Response, String> {
    let batch = staged_attachment_batch(&app, &batch_id)?;
    let _read_lease = batch.read_lease()?;
    let file = batch
        .files
        .get(&attachment_id)
        .ok_or_else(|| "INCOMING_SHARE_NOT_FOUND: 分享附件已过期或不存在".to_string())?;

    if file.oversized {
        return Err("INCOMING_SHARE_TOO_LARGE: 文件超出 50 MB 上限".to_string());
    }

    let path = file.path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _lease = _read_lease;
        fs::read(path)
            .map(tauri::ipc::Response::new)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn incoming_share_commit_attachment(
    app: AppHandle,
    batch_id: String,
    attachment_id: String,
) -> Result<CommittedShareAttachment, String> {
    let batch = staged_attachment_batch(&app, &batch_id)?;
    let _read_lease = batch.read_lease()?;
    let file = batch
        .files
        .get(&attachment_id)
        .ok_or_else(|| "INCOMING_SHARE_NOT_FOUND: 分享附件已过期或不存在".to_string())?;

    if file.oversized {
        return Err("INCOMING_SHARE_TOO_LARGE: 文件超出 50 MB 上限".to_string());
    }

    file.commit_once(async {
        let url = crate::resource_upload::store_owned_file(
            &app,
            &file.path,
            &file.file_name,
            &file.mime_type,
            None,
            None,
        )
        .await?;
        let is_local = !url.starts_with("http://") && !url.starts_with("https://");

        let result = CommittedShareAttachment {
            url,
            file_name: file.file_name.clone(),
            file_size: file.size,
            mime_type: file.mime_type.clone(),
            is_local,
        };
        Ok(result)
    })
    .await
}

#[tauri::command]
pub async fn incoming_share_read_image_data_url(
    app: AppHandle,
    batch_id: String,
    attachment_id: String,
) -> Result<String, String> {
    let batch = {
        let store = app.state::<StagedShareBatches>();
        let guard = store
            .batches
            .lock()
            .map_err(|_| "INCOMING_SHARE_READ_FAILED: staged store poisoned".to_string())?;
        guard
            .get(&batch_id)
            .cloned()
            .ok_or_else(|| "INCOMING_SHARE_NOT_FOUND: 图片已过期或不存在".to_string())?
    };
    let read_lease = batch.read_lease()?;
    let file = batch
        .files
        .get(&attachment_id)
        .ok_or_else(|| "INCOMING_SHARE_NOT_FOUND: 图片已过期或不存在".to_string())?;
    if !file.is_image || file.oversized {
        return Err("INCOMING_SHARE_UNSUPPORTED: 该附件不支持发送给 AI 识图".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let _read_lease = read_lease;
        let file = batch
            .files
            .get(&attachment_id)
            .ok_or_else(|| "INCOMING_SHARE_NOT_FOUND: 图片已过期或不存在".to_string())?;
        encode_image_for_ai(&file.path, &file.mime_type, file.size)
    })
    .await
    .map_err(|e| format!("INCOMING_SHARE_READ_FAILED: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("tau-share-test-{label}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn extracts_url_and_title_from_mixed_browser_and_wechat_text() {
        let (subject, text, url) = normalize_text_and_url(
            None,
            Some("SQLite WAL 实践 https://example.com/wal）。".to_string()),
            None,
        );
        assert_eq!(subject.as_deref(), Some("SQLite WAL 实践"));
        assert_eq!(text, None);
        assert_eq!(url.as_deref(), Some("https://example.com/wal"));

        let (subject2, text2, url2) = normalize_text_and_url(
            Some("标题".to_string()),
            Some("https://example.com/a".to_string()),
            Some("https://example.com/a".to_string()),
        );
        assert_eq!(subject2.as_deref(), Some("标题"));
        assert_eq!(text2, None);
        assert_eq!(url2.as_deref(), Some("https://example.com/a"));

        let (subject3, text3, url3) =
            normalize_text_and_url(None, Some("一段纯文字书摘，没有网址".to_string()), None);
        assert_eq!(subject3, None);
        assert_eq!(text3.as_deref(), Some("一段纯文字书摘，没有网址"));
        assert_eq!(url3, None);
    }

    #[test]
    fn hands_off_single_markdown_and_marks_oversized_and_rejects_traversal() {
        // Markdown 在导入页完成或取消前仍保留原文件，支持消费者重挂后的重投。
        let md_dir = temp_dir("md");
        let md_path = md_dir.join("笔记.md");
        fs::write(&md_path, "\u{feff}# 标题\n正文").unwrap();
        let manifest_path = md_dir.join("manifest.json");
        fs::write(
            &manifest_path,
            serde_json::json!({
                "files": [{
                    "fileName": "笔记.md",
                    "mimeType": "text/markdown",
                    "localPath": md_path.to_string_lossy(),
                    "size": 18
                }]
            })
            .to_string(),
        )
        .unwrap();
        let (batch, staged) = load_batch_from_manifest_path(&manifest_path).unwrap();
        assert!(staged.is_some());
        assert_eq!(
            batch.markdown_handoff,
            Some(IncomingFile {
                title: "笔记".to_string(),
                markdown: "# 标题\n正文".to_string()
            })
        );
        assert!(md_dir.exists());
        staged.as_ref().unwrap().discard();
        drop(staged);
        assert!(!md_dir.exists());

        // 通用文件：合法项保留、超限项标记 oversized、越界路径被忽略
        let mix_dir = temp_dir("mix");
        let ok_file = mix_dir.join("doc.pdf");
        let big_file = mix_dir.join("video.mov");
        let outside = temp_dir("outside").join("secret.txt");
        fs::write(&ok_file, b"%PDF-1.4").unwrap();
        fs::write(&big_file, b"stub").unwrap();
        fs::write(&outside, b"secret").unwrap();
        let mix_manifest = mix_dir.join("manifest.json");
        fs::write(
            &mix_manifest,
            serde_json::json!({
                "sourceApp": "文件",
                "files": [
                    { "fileName": "doc.pdf", "mimeType": "application/pdf", "localPath": ok_file.to_string_lossy(), "size": 1024 },
                    { "fileName": "video.mov", "mimeType": "video/quicktime", "localPath": big_file.to_string_lossy(), "size": MAX_SHARE_FILE_BYTES + 10 },
                    { "fileName": "secret.txt", "mimeType": "text/plain", "localPath": outside.to_string_lossy(), "size": 6 }
                ]
            })
            .to_string(),
        )
        .unwrap();
        let (mix_batch, mix_staged) = load_batch_from_manifest_path(&mix_manifest).unwrap();
        assert!(mix_staged.is_some());
        assert_eq!(mix_batch.attachments.len(), 2);
        assert!(!mix_batch.attachments[0].oversized);
        assert!(mix_batch.attachments[1].oversized);
        assert_eq!(mix_batch.attachments[1].file_name, "video.mov");
        let _ = fs::remove_dir_all(&mix_dir);
        let _ = fs::remove_dir_all(outside.parent().unwrap());
    }

    #[test]
    fn enforces_image_limit_and_validates_batch_id_and_pruning() {
        let dir = temp_dir("limit");
        let mut raw_files = Vec::new();
        for i in 0..11 {
            let p = dir.join(format!("p{i}.png"));
            fs::write(&p, b"not-a-real-png").unwrap();
            raw_files.push(RawShareFile {
                file_name: format!("p{i}.png"),
                mime_type: "image/png".to_string(),
                local_path: p.to_string_lossy().into_owned(),
                size: Some(14),
            });
        }
        let (batch, staged) = build_batch_from_manifest(
            RawShareManifest {
                files: raw_files,
                ..Default::default()
            },
            Some(dir.clone()),
        )
        .unwrap();
        assert_eq!(batch.attachments.len(), MAX_SHARE_IMAGES);
        assert_eq!(batch.truncated_count, 2);

        let mut store = HashMap::new();
        prune_and_insert_batch(&mut store, batch.batch_id.clone(), staged.unwrap());
        assert_eq!(store.len(), 1);
        assert!(is_valid_batch_id("abc-123_XYZ"));
        assert!(!is_valid_batch_id("../escape"));
        assert!(!is_valid_batch_id(""));

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn relative_manifest_survives_move_and_discard_waits_for_readers() {
        let source = temp_dir("move");
        let bytes = b"%PDF-1.4 shared content";
        fs::write(source.join("report.pdf"), bytes).unwrap();
        let manifest = RawShareManifest {
            files: vec![RawShareFile {
                file_name: "report.pdf".to_string(),
                mime_type: "application/pdf".to_string(),
                local_path: "report.pdf".to_string(),
                size: Some(bytes.len() as u64),
            }],
            ..Default::default()
        };
        fs::write(
            source.join("manifest.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        let moved = source.with_file_name(format!("tau-share-moved-{}", uuid::Uuid::new_v4()));
        fs::rename(&source, &moved).unwrap();
        let (batch, staged) = load_batch_from_manifest_path(&moved.join("manifest.json")).unwrap();
        let mut store = HashMap::new();
        prune_and_insert_batch(&mut store, batch.batch_id.clone(), staged.unwrap());
        let reader = store.get(&batch.batch_id).unwrap().clone();
        reader.discard();
        store.remove(&batch.batch_id);
        assert_eq!(
            fs::read(&reader.files[&batch.attachments[0].id].path).unwrap(),
            bytes
        );
        drop(reader);
        assert!(!moved.exists());
    }

    #[tokio::test]
    async fn concurrent_attachment_commits_share_success_and_failed_upload_can_retry() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let file = Arc::new(StagedFile {
            path: PathBuf::new(),
            file_name: "a.pdf".to_string(),
            mime_type: "application/pdf".to_string(),
            size: 1,
            oversized: false,
            is_image: false,
            committed: tokio::sync::Mutex::new(None),
        });
        assert!(file
            .commit_once(async { Err("offline".to_string()) })
            .await
            .is_err());
        let uploads = Arc::new(AtomicUsize::new(0));
        let (started, waiting) = tokio::sync::oneshot::channel();
        let (release, released) = tokio::sync::oneshot::channel();
        let first_file = file.clone();
        let first_uploads = uploads.clone();
        let first = tokio::spawn(async move {
            first_file
                .commit_once(async {
                    first_uploads.fetch_add(1, Ordering::SeqCst);
                    started.send(()).unwrap();
                    released.await.unwrap();
                    Ok(CommittedShareAttachment {
                        url: "https://files.example/a.pdf".to_string(),
                        file_name: "a.pdf".to_string(),
                        file_size: 1,
                        mime_type: "application/pdf".to_string(),
                        is_local: false,
                    })
                })
                .await
        });
        waiting.await.unwrap();
        let second = tokio::spawn(async move {
            file.commit_once(async {
                uploads.fetch_add(1, Ordering::SeqCst);
                Err("duplicate upload".to_string())
            })
            .await
        });
        release.send(()).unwrap();
        let first_result = first.await.unwrap().unwrap();
        let second_result = second.await.unwrap().unwrap();
        assert_eq!(first_result.url, second_result.url);
    }

    #[test]
    fn image_dimension_budget_rejects_before_decoding_pixels() {
        let dir = temp_dir("pixels");
        let path = dir.join("large.png");
        // 外部 PNG 的 IHDR 声明一亿像素，压缩体积不能成为解码预算。
        fs::write(
            &path,
            [
                0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
                0x44, 0x52, 0x00, 0x00, 0x27, 0x10, 0x00, 0x00, 0x27, 0x10, 0x08, 0x06, 0x00, 0x00,
                0x00, 0xba, 0x4e, 0x62, 0x27, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78,
                0x9c, 0x63, 0x60, 0x60, 0x60, 0xf8, 0x0f, 0x00, 0x01, 0x04, 0x01, 0x00, 0x5f, 0xe5,
                0xc3, 0x4b, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
            ],
        )
        .unwrap();
        assert!(
            build_image_thumbnail_data_url(&path, fs::metadata(&path).unwrap().len()).is_none()
        );
        assert!(
            encode_image_for_ai(&path, "image/png", fs::metadata(&path).unwrap().len())
                .unwrap_err()
                .starts_with("SHARE_IMAGE_TOO_LARGE")
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn retired_consumer_cannot_reclaim_after_a_new_consumer_mounts() {
        let state = StagedShareBatches::default();
        assert!(state.can_claim("old").unwrap());
        state.retire("old".to_string()).unwrap();
        assert!(!state.can_claim("old").unwrap());
        assert!(state.can_claim("new").unwrap());
    }

    #[test]
    fn markdown_replays_after_release_and_stale_ack_cannot_delete_the_new_claim() {
        let dir = temp_dir("replay");
        fs::write(dir.join("a.md"), "# A").unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"files":[{"fileName":"a.md","localPath":"a.md"}]}"#,
        )
        .unwrap();
        let (batch, staged) = load_batch_from_manifest_path(&dir.join("manifest.json")).unwrap();
        let id = batch.batch_id.clone();
        let mut batches = HashMap::from([(id.clone(), Arc::new(staged.unwrap()))]);
        let mut delivery = Some(ShareDelivery {
            batch,
            claim_id: None,
        });
        delivery.as_mut().unwrap().claim("old".to_string());
        delivery.as_mut().unwrap().claim_id = None;
        let IncomingShareTakeResult::Batch { batch: replayed } =
            delivery.as_mut().unwrap().claim("new".to_string())
        else {
            panic!("未重投");
        };
        assert_eq!(replayed.markdown_handoff.unwrap().markdown, "# A");
        assert!(acknowledge_delivery(&mut delivery, &mut batches, &id, "old").is_err());
        assert!(dir.join("a.md").is_file());
        acknowledge_delivery(&mut delivery, &mut batches, &id, "new").unwrap();
        assert!(!dir.exists());
        acknowledge_delivery(&mut delivery, &mut batches, &id, "new").unwrap();
    }

    #[test]
    fn expiry_only_reclaims_a_released_delivery_and_never_an_open_import() {
        let dir = temp_dir("released-expiry");
        fs::write(dir.join("manifest.json"), r#"{"text":"pending"}"#).unwrap();
        let (batch, staged) = load_batch_from_manifest_path(&dir.join("manifest.json")).unwrap();
        let mut batches = HashMap::from([(batch.batch_id.clone(), Arc::new(staged.unwrap()))]);
        let mut delivery = Some(ShareDelivery {
            batch,
            claim_id: Some("owner".to_string()),
        });
        let future = Instant::now() + STAGED_BATCH_TTL + Duration::from_secs(1);
        expire_released_delivery(&mut delivery, &mut batches, future);
        assert!(dir.exists());
        delivery.as_mut().unwrap().claim_id = None;
        expire_released_delivery(&mut delivery, &mut batches, future);
        assert!(delivery.is_none());
        assert!(!dir.exists());
    }

    #[test]
    fn unconfirmed_batch_survives_store_teardown_and_disk_lease_blocks_expiry() {
        let root = temp_dir("restart");
        let dir = root.join("batch");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("manifest.json"), r#"{"text":"未确认内容"}"#).unwrap();
        let (_, staged) = load_batch_from_manifest_path(&dir.join("manifest.json")).unwrap();
        let future = SystemTime::now() + STAGED_BATCH_TTL + Duration::from_secs(1);
        prune_share_directories(&root, &HashSet::new(), future);
        assert!(dir.is_dir());
        drop(staged);
        assert!(dir.is_dir());
        let (replayed, staged) = load_batch_from_manifest_path(&dir.join("manifest.json")).unwrap();
        assert_eq!(replayed.text.as_deref(), Some("未确认内容"));
        drop(staged);
        prune_share_directories(&root, &HashSet::new(), future);
        assert!(!dir.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn released_cache_yields_disk_lease_only_after_last_reader() {
        let root = temp_dir("reader-lease");
        let dir = root.join("batch");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("manifest.json"), r#"{"text":"pending"}"#).unwrap();
        let (_, staged) = load_batch_from_manifest_path(&dir.join("manifest.json")).unwrap();
        let staged = staged.unwrap();
        let reader = staged.read_lease().unwrap();
        staged.release_lease();
        let future = SystemTime::now() + STAGED_BATCH_TTL + Duration::from_secs(1);
        prune_share_directories(&root, &HashSet::new(), future);
        assert!(dir.exists());
        drop(reader);
        prune_share_directories(&root, &HashSet::new(), future);
        assert!(!dir.exists());
        assert!(staged.read_lease().is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn owned_inbox_copy_preserves_content_and_oversize_only_creates_a_placeholder() {
        let source = temp_dir("inbox-copy");
        let target = temp_dir("inbox-target");
        let regular = source.join("a.md");
        fs::write(&regular, b"# local copy").unwrap();
        let (path, size) = copy_incoming_to_batch(&regular, &target).unwrap();
        assert_eq!(fs::read(path).unwrap(), b"# local copy");
        assert_eq!(size, 12);
        let oversized = source.join("large.pdf");
        fs::File::create(&oversized)
            .unwrap()
            .set_len(MAX_SHARE_FILE_BYTES + 1)
            .unwrap();
        let (path, size) = copy_incoming_to_batch(&oversized, &target).unwrap();
        assert_eq!(size, MAX_SHARE_FILE_BYTES + 1);
        assert_eq!(fs::metadata(path).unwrap().len(), 0);
        fs::remove_dir_all(source).unwrap();
        fs::remove_dir_all(target).unwrap();
    }

    #[test]
    fn disk_expiry_preserves_active_batches_and_only_cleans_expired_directories() {
        let root = temp_dir("expiry");
        let active = root.join("active");
        let stale = root.join("stale");
        fs::create_dir_all(&active).unwrap();
        fs::create_dir_all(&stale).unwrap();
        let now = SystemTime::now() + STAGED_BATCH_TTL + Duration::from_secs(1);
        prune_share_directories(&root, &HashSet::from([active.clone()]), now);
        assert!(active.is_dir());
        assert!(!stale.exists());
        prune_share_directories(&root, &HashSet::new(), SystemTime::now());
        assert!(active.is_dir());
        fs::remove_dir_all(root).unwrap();
    }
}
