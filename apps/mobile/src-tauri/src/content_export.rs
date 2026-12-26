//! 移动端内容导出与系统分享：将前端生成的 Markdown/纯文本/长图 PNG 暂存至应用缓存目录，
//! 再经平台原生桥接唤起系统分享面板或写入相册（不依赖浏览器 download 能力）。

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Manager};

const MAX_EXPORT_BYTES: usize = 20 * 1024 * 1024;
const EXPORT_CACHE_SUBDIR: &str = "share-export";
const CACHE_PRUNE_AGE: Duration = Duration::from_secs(60 * 60);
const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportShareFilePayload {
    pub file_name: String,
    pub mime_type: String,
    pub title: Option<String>,
    pub text: Option<String>,
    pub base64_data: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSaveImagePayload {
    pub file_name: String,
    pub base64_data: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSaveImageResult {
    /// "saved"（安卓已写入系统相册）| "shared"（iOS 经系统分享面板由用户选择存储图像）
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
}

fn validate_share_mime(mime: &str) -> Result<&'static str, String> {
    match mime.trim() {
        "text/markdown" => Ok("md"),
        "text/plain" => Ok("txt"),
        "image/png" => Ok("png"),
        "application/zip" => Ok("zip"),
        other => Err(format!("EXPORT_INVALID_MIME: 不支持的导出类型 {other}")),
    }
}

fn sanitize_export_filename(raw: &str, default_ext: &str) -> String {
    let trimmed = raw.trim();
    let suffix = format!(".{default_ext}");
    let stem_raw = if trimmed.to_ascii_lowercase().ends_with(&suffix) {
        &trimmed[..trimmed.len() - suffix.len()]
    } else {
        trimmed
    };

    let mut clean = String::new();
    let mut prev_space = false;
    for ch in stem_raw.chars() {
        if ch.is_whitespace() {
            if !prev_space && !clean.is_empty() {
                clean.push('-');
                prev_space = true;
            }
            continue;
        }
        if ch.is_control() || matches!(ch, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*') {
            continue;
        }
        prev_space = false;
        clean.push(ch);
        if clean.chars().count() >= 80 {
            break;
        }
    }
    let clean = clean.trim_matches(|ch| ch == '.' || ch == '-');
    let base = if clean.is_empty() {
        "tau-export"
    } else {
        clean
    };
    format!("{base}.{default_ext}")
}

fn decode_payload_bytes(text: Option<&str>, base64_data: Option<&str>) -> Result<Vec<u8>, String> {
    let bytes = match (text, base64_data) {
        (Some(content), None) => content.as_bytes().to_vec(),
        (None, Some(encoded)) => base64::engine::general_purpose::STANDARD
            .decode(encoded.trim())
            .map_err(|e| format!("EXPORT_INVALID_BASE64: 导出数据编码无效: {e}"))?,
        (Some(_), Some(_)) => {
            return Err("EXPORT_INVALID_PAYLOAD: 文本与二进制内容不能同时传入".to_string())
        }
        (None, None) => return Err("EXPORT_EMPTY_PAYLOAD: 导出内容为空".to_string()),
    };
    if bytes.is_empty() {
        return Err("EXPORT_EMPTY_PAYLOAD: 导出内容为空".to_string());
    }
    if bytes.len() > MAX_EXPORT_BYTES {
        return Err(format!(
            "EXPORT_TOO_LARGE: 导出文件超过上限（最大 {} MB）",
            MAX_EXPORT_BYTES / (1024 * 1024)
        ));
    }
    Ok(bytes)
}

fn prune_old_exports(root: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if now
            .duration_since(modified)
            .is_ok_and(|age| age > CACHE_PRUNE_AGE)
        {
            let path = entry.path();
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(path);
            } else {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

fn write_staged_export_file(
    app: &AppHandle,
    file_name: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    let root = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("EXPORT_CACHE_FAILED: 无法定位缓存目录: {e}"))?
        .join(EXPORT_CACHE_SUBDIR);
    std::fs::create_dir_all(&root)
        .map_err(|e| format!("EXPORT_CACHE_FAILED: 无法创建导出缓存目录: {e}"))?;
    prune_old_exports(&root);
    // 每次导出放进独立子目录，避免冲突同时保留可读文件名供系统分享页展示
    let batch_dir = root.join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&batch_dir)
        .map_err(|e| format!("EXPORT_CACHE_FAILED: 无法创建导出临时目录: {e}"))?;
    let target = batch_dir.join(file_name);
    std::fs::write(&target, bytes)
        .map_err(|e| format!("EXPORT_WRITE_FAILED: 写入临时导出文件失败: {e}"))?;
    Ok(target)
}

#[tauri::command]
pub async fn export_share_file(
    app: AppHandle,
    payload: ExportShareFilePayload,
) -> Result<(), String> {
    let ext = validate_share_mime(&payload.mime_type)?;
    let bytes = decode_payload_bytes(payload.text.as_deref(), payload.base64_data.as_deref())?;
    if ext == "png" && !bytes.starts_with(PNG_MAGIC) {
        return Err("EXPORT_INVALID_PNG: 图片数据格式无效".to_string());
    }
    let file_name = sanitize_export_filename(&payload.file_name, ext);
    let title = payload
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&file_name)
        .to_string();
    let staged = write_staged_export_file(&app, &file_name, &bytes)?;
    platform_share_file(
        &app,
        staged.to_string_lossy().into_owned(),
        payload.mime_type.trim().to_string(),
        title,
    )
    .await
}

#[tauri::command]
pub async fn export_save_image(
    app: AppHandle,
    payload: ExportSaveImagePayload,
) -> Result<ExportSaveImageResult, String> {
    let bytes = decode_payload_bytes(None, Some(&payload.base64_data))?;
    if !bytes.starts_with(PNG_MAGIC) {
        return Err("EXPORT_INVALID_PNG: 图片数据格式无效".to_string());
    }
    let file_name = sanitize_export_filename(&payload.file_name, "png");
    let staged = write_staged_export_file(&app, &file_name, &bytes)?;
    platform_save_image(&app, staged.to_string_lossy().into_owned(), file_name).await
}

#[cfg(target_os = "android")]
async fn platform_share_file(
    app: &AppHandle,
    path: String,
    mime_type: String,
    title: String,
) -> Result<(), String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("EXPORT_SHARE_FAILED: 主窗口不可用".to_string());
    };
    let (sender, receiver) = tokio::sync::oneshot::channel::<i32>();
    window
        .with_webview(move |webview| {
            webview.jni_handle().exec(move |env, activity, _webview| {
                let code = env
                    .new_string(&path)
                    .and_then(|jpath| {
                        env.new_string(&mime_type).and_then(|jmime| {
                            env.new_string(&title).and_then(|jtitle| {
                                env.call_method(
                                    activity,
                                    "shareExportFile",
                                    "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)I",
                                    &[(&jpath).into(), (&jmime).into(), (&jtitle).into()],
                                )
                            })
                        })
                    })
                    .and_then(|value| value.i())
                    .unwrap_or_else(|_| {
                        let _ = env.exception_clear();
                        -1
                    });
                let _ = sender.send(code);
            });
        })
        .map_err(|e| format!("EXPORT_SHARE_FAILED: {e}"))?;
    match receiver.await {
        Ok(0) => Ok(()),
        _ => Err("EXPORT_SHARE_FAILED: 无法拉起系统分享面板".to_string()),
    }
}

#[cfg(target_os = "android")]
async fn platform_save_image(
    app: &AppHandle,
    path: String,
    file_name: String,
) -> Result<ExportSaveImageResult, String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("EXPORT_SAVE_FAILED: 主窗口不可用".to_string());
    };
    let (sender, receiver) = tokio::sync::oneshot::channel::<Result<String, String>>();
    window
        .with_webview(move |webview| {
            webview.jni_handle().exec(move |env, activity, _webview| {
                let result = (|| -> Result<String, String> {
                    let jpath = env
                        .new_string(&path)
                        .map_err(|e| format!("EXPORT_SAVE_FAILED: {e}"))?;
                    let jname = env
                        .new_string(&file_name)
                        .map_err(|e| format!("EXPORT_SAVE_FAILED: {e}"))?;
                    let output = env
                        .call_method(
                            activity,
                            "saveImageToGallery",
                            "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                            &[(&jpath).into(), (&jname).into()],
                        )
                        .and_then(|value| value.l())
                        .map_err(|e| {
                            let _ = env.exception_clear();
                            format!("EXPORT_SAVE_FAILED: {e}")
                        })?;
                    if output.is_null() {
                        return Err("EXPORT_SAVE_FAILED: 保存图片失败".to_string());
                    }
                    let text: String = env
                        .get_string(&jni::objects::JString::from(output))
                        .map(Into::into)
                        .map_err(|e| {
                            let _ = env.exception_clear();
                            format!("EXPORT_SAVE_FAILED: {e}")
                        })?;
                    if text.is_empty() {
                        return Err("EXPORT_SAVE_FAILED: 保存图片失败".to_string());
                    }
                    Ok(text)
                })();
                let _ = sender.send(result);
            });
        })
        .map_err(|e| format!("EXPORT_SAVE_FAILED: {e}"))?;
    let location = receiver
        .await
        .map_err(|_| "EXPORT_SAVE_FAILED: 保存通道中断".to_string())??;
    Ok(ExportSaveImageResult {
        mode: if location == "shared" {
            "shared"
        } else {
            "saved"
        }
        .to_string(),
        location: if location == "shared" {
            None
        } else {
            Some(location)
        },
    })
}

#[cfg(target_os = "ios")]
extern "C" {
    fn tau_ios_share_file(path: *const std::ffi::c_char, title: *const std::ffi::c_char) -> i32;
}

#[cfg(target_os = "ios")]
async fn platform_share_file(
    _app: &AppHandle,
    path: String,
    _mime_type: String,
    title: String,
) -> Result<(), String> {
    let c_path = std::ffi::CString::new(path)
        .map_err(|_| "EXPORT_SHARE_FAILED: 导出路径包含非法字符".to_string())?;
    let c_title = std::ffi::CString::new(title)
        .map_err(|_| "EXPORT_SHARE_FAILED: 分享标题包含非法字符".to_string())?;
    let code = unsafe { tau_ios_share_file(c_path.as_ptr(), c_title.as_ptr()) };
    if code == 0 {
        Ok(())
    } else {
        Err("EXPORT_SHARE_FAILED: 无法拉起系统分享面板".to_string())
    }
}

#[cfg(target_os = "ios")]
async fn platform_save_image(
    app: &AppHandle,
    path: String,
    file_name: String,
) -> Result<ExportSaveImageResult, String> {
    // iOS 通过系统分享面板提供「存储图像」，避免静默请求相册写权限
    platform_share_file(app, path, "image/png".to_string(), file_name).await?;
    Ok(ExportSaveImageResult {
        mode: "shared".to_string(),
        location: None,
    })
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn platform_share_file(
    _app: &AppHandle,
    _path: String,
    _mime_type: String,
    _title: String,
) -> Result<(), String> {
    Err("EXPORT_UNSUPPORTED_PLATFORM: 系统分享仅在移动端可用".to_string())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn platform_save_image(
    _app: &AppHandle,
    _path: String,
    _file_name: String,
) -> Result<ExportSaveImageResult, String> {
    Err("EXPORT_UNSUPPORTED_PLATFORM: 相册保存仅在移动端可用".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_filename_strips_path_traversal_and_enforces_extension() {
        assert_eq!(
            sanitize_export_filename("../../secret:plan?.md", "md"),
            "secretplan.md"
        );
        assert_eq!(
            sanitize_export_filename("  产品 规划\t复盘  ", "png"),
            "产品-规划-复盘.png"
        );
        assert_eq!(sanitize_export_filename("...", "md"), "tau-export.md");
    }

    #[test]
    fn mime_whitelist_rejects_executable_or_unknown_types() {
        assert_eq!(validate_share_mime("text/markdown").unwrap(), "md");
        assert_eq!(validate_share_mime("text/plain").unwrap(), "txt");
        assert_eq!(validate_share_mime("image/png").unwrap(), "png");
        assert!(validate_share_mime("application/vnd.android.package-archive").is_err());
        assert!(validate_share_mime("text/html").is_err());
    }

    #[test]
    fn decode_payload_enforces_non_empty_and_size_limit() {
        assert!(decode_payload_bytes(None, None).is_err());
        assert!(decode_payload_bytes(Some(""), None).is_err());
        let ok = decode_payload_bytes(Some("# Hello"), None).unwrap();
        assert_eq!(ok, b"# Hello");
        let oversized = "a".repeat(MAX_EXPORT_BYTES + 1);
        assert!(decode_payload_bytes(Some(&oversized), None).is_err());
    }
}
