use std::{
    fs,
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex, OnceLock},
    time::Instant,
};
use tau_ink_document::Change;
use tau_ink_store::Store;
use tauri::{
    ipc::{InvokeResponseBody, IpcResponse},
    Manager,
};

// 页面只用同一轮的短往返校准单调时钟，不与系统时间相减。
pub(crate) fn clock_ms() -> f64 {
    static ORIGIN: LazyLock<Instant> = LazyLock::new(Instant::now);
    ORIGIN.elapsed().as_secs_f64() * 1000.0
}

const LIMIT: u64 = 24 * 1024 * 1024;

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FileCosts {
    cloned: bool,
    prefix_us: u64,
    write_us: u64,
    sync_us: u64,
    rename_us: u64,
}

#[cfg(target_os = "ios")]
fn clone_prefix(file: &fs::File, temp: &Path) -> bool {
    use std::{
        ffi::CString,
        os::unix::{ffi::OsStrExt, io::AsRawFd},
    };
    let Ok(name) = CString::new(temp.as_os_str().as_bytes()) else {
        return false;
    };
    // 只从已确认的句柄克隆。目标已存在或文件系统不支持时走原来的受限复制。
    unsafe { libc::fclonefileat(file.as_raw_fd(), libc::AT_FDCWD, name.as_ptr(), 0) == 0 }
}

fn replace(
    path: &Path,
    bytes: &[u8],
    interrupt: bool,
    prefix: Option<&mut fs::File>,
    retain: bool,
    prefer_clone: bool,
) -> io::Result<(fs::File, u64, FileCosts)> {
    let start = Instant::now();
    let mut costs = FileCosts::default();
    #[cfg(not(target_os = "ios"))]
    let _ = prefer_clone;
    let copy = if let Some(file) = prefix.as_ref() {
        file.metadata()?
            .len()
            .checked_sub(2)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "合成稿前缀缺失"))?
    } else {
        0
    };
    if copy > LIMIT || bytes.len() as u64 > LIMIT - copy {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "文件超过实验上限",
        ));
    }
    let temp = path.with_extension("pending");
    #[cfg(target_os = "ios")]
    if prefer_clone {
        costs.cloned = prefix.as_ref().is_some_and(|old| clone_prefix(old, &temp));
    }
    let mut file = fs::File::options()
        .write(true)
        .read(retain)
        .create(!costs.cloned)
        .truncate(!costs.cloned)
        .open(&temp)?;
    if costs.cloned {
        file.seek(io::SeekFrom::Start(copy))?;
    } else if let Some(previous) = prefix {
        // 保持已提交文件的句柄，避免一边替换路径一边读到另一份基线。
        previous.rewind()?;
        if io::copy(&mut previous.take(copy), &mut file)? != copy {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "合成稿前缀不完整",
            ));
        }
    }
    costs.prefix_us = start.elapsed().as_micros() as u64;
    let write = Instant::now();
    file.write_all(bytes)?;
    costs.write_us = write.elapsed().as_micros() as u64;
    let sync = Instant::now();
    file.sync_all()?;
    costs.sync_us = sync.elapsed().as_micros() as u64;
    if interrupt {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "已在替换测试文件之前中断",
        ));
    }
    let rename = Instant::now();
    fs::rename(temp, path)?;
    costs.rename_us = rename.elapsed().as_micros() as u64;
    Ok((file, copy + bytes.len() as u64, costs))
}

fn access(dir: &Path, action: &str, data: Option<&str>) -> io::Result<Option<String>> {
    fs::create_dir_all(dir)?;
    let scoped;
    let name = match action {
        "request" => "request.json",
        "report" => "report.json",
        "board" => "board.json",
        "page1" => "page1.json",
        "page2" => "page2.json",
        "trial" => "trial.json",
        "replay" => "replay.json",
        "fixture" | "interrupt-fixture" => "fixture.json",
        "fixture1" => "fixture1.json",
        "fixture2" => "fixture2.json",
        "copy1" => "copy1.json",
        "copy2" => "copy2.json",
        key if key.starts_with("sample-") || key.starts_with("fixture-sample-") => {
            let id = key.strip_prefix("fixture-").unwrap_or(key);
            if !matches!(
                id,
                "sample-script" | "sample-formula" | "sample-angle" | "sample-mark" | "sample-cut"
            ) {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, "无效的样例"));
            }
            scoped = format!("{key}.json");
            &scoped
        }
        "progress" => "progress.json",
        "diagnostics" => "diagnostics.json",
        key if key.starts_with("volume-") => {
            let n = key[7..]
                .parse::<u8>()
                .ok()
                .filter(|n| (1..=100).contains(n))
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "练习页超出范围"))?;
            scoped = format!("volume-{n}.json");
            &scoped
        }
        _ => return Err(io::Error::new(io::ErrorKind::InvalidInput, "未知实验区")),
    };
    let path = dir.join(name);
    if let Some(value) = data {
        if matches!(action, "request" | "trial" | "replay") || draft_key(action).is_some() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "只读实验材料"));
        }
        replace(
            &path,
            value.as_bytes(),
            action == "interrupt-fixture",
            None,
            false,
            false,
        )?;
        return Ok(None);
    }
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if metadata.len() > LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "文件超过实验上限",
        ));
    }
    let value = fs::read_to_string(&path)?;
    if action == "request" {
        fs::rename(path, dir.join("last-request.json"))?;
    }
    Ok(Some(value))
}

#[derive(Default)]
pub struct FixtureStore {
    writer: Mutex<Writer>,
    directory: OnceLock<PathBuf>,
}

#[derive(Default)]
struct Writer {
    generation: u64,
    fixture: Fixture,
    database: Option<PathBuf>,
    drafts: Option<Store>,
}

fn draft_key(key: &str) -> Option<&str> {
    match key {
        "page1" => Some("ink-lab-mathematics/1/page/1"),
        "page2" => Some("ink-lab-mathematics/1/page/2"),
        "board" | "copy1" | "copy2" | "sample-script" | "sample-formula" | "sample-angle"
        | "sample-mark" | "sample-cut" => Some(key),
        _ => None,
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Submission {
    base: Option<String>,
    change: Change,
    confirm: Option<Confirmation>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Confirmation {
    current: String,
    revision: i64,
}

#[tauri::command]
pub async fn draft(
    app: tauri::AppHandle,
    writer: u64,
    key: String,
    data: Option<String>,
    drain: Option<bool>,
) -> Result<InvokeResponseBody, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let key = draft_key(&key).ok_or("无效的手写页")?;
        let fixture = app.state::<FixtureStore>();
        let mut state = fixture.writer.lock().map_err(|_| "手写队列中断")?;
        if state.generation != writer || writer == 0 {
            return Err("手写页面已重载".to_owned());
        }
        // WebView 重连时请求已被消费。只有实际打开手写页才允许碰该库。
        if state.drafts.is_none() {
            let path = state.database.as_ref().ok_or("当前回放不访问手写库")?;
            state.drafts = Some(Store::open(path).map_err(|e| e.to_string())?);
        }
        let store = state.drafts.as_mut().ok_or("手写库未打开")?;
        let bytes = if let Some(data) = data {
            if data.len() as u64 > LIMIT {
                return Err("手写编辑超出容量".to_owned());
            }
            let input: Submission = serde_json::from_str(&data).map_err(|_| "手写编辑无效")?;
            if let Some(check) = input.confirm {
                let token = store
                    .confirm_edit(
                        key,
                        &check.current,
                        check.revision,
                        input.base.as_deref(),
                        input.change,
                    )
                    .map_err(|e| e.to_string())?;
                return Ok(InvokeResponseBody::Raw(
                    serde_json::to_vec(&token).map_err(|_| "无法读取手写回执")?,
                ));
            }
            let start = Instant::now();
            let result = store
                .commit(key, input.base.as_deref(), input.change)
                .map_err(|e| e.to_string())?;
            serde_json::to_vec(&serde_json::json!({
                "token":result.token, "revision":result.revision,
                "bytes":result.bytes, "checkpoint":result.checkpoint, "lowSpace":result.low_space,
                "commitUs":start.elapsed().as_micros() as u64
            }))
        } else {
            #[derive(serde::Serialize)]
            struct Opened<'a> {
                token: &'a str,
                revision: i64,
                snapshot: i64,
                document: &'a tau_ink_document::Document,
            }
            let mut copies = Vec::new();
            if key == "board" {
                for name in ["copy1", "copy2"] {
                    if store.contains(name).map_err(|e| e.to_string())? {
                        copies.push(name);
                    }
                }
            }
            if drain == Some(true) {
                store.drain().map_err(|e| e.to_string())?;
            }
            let low_space = store.low_space().map_err(|e| e.to_string())?;
            let page = store.read(key).map_err(|e| e.to_string())?.map(|p| Opened {
                token: p.token(),
                revision: p.revision(),
                snapshot: p.snapshot_revision(),
                document: p.document(),
            });
            serde_json::to_vec(&(page, copies, low_space))
        }
        .map_err(|_| "无法读取手写稿")?;
        Ok(InvokeResponseBody::Raw(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

impl FixtureStore {
    fn directory(&self, app: &tauri::AppHandle) -> Result<&Path, String> {
        if let Some(path) = self.directory.get() {
            return Ok(path);
        }
        // Android 路径解析会同步请求移动插件，同一应用实例只保留成功结果。
        #[cfg(target_os = "android")]
        let dir = app.path().app_data_dir().map(|dir| dir.join("files"));
        #[cfg(not(target_os = "android"))]
        let dir = app.path().document_dir();
        let path = dir.map_err(|e| e.to_string())?;
        Ok(self.directory.get_or_init(|| path))
    }
}

// 只缓存隔离回放的最后一次成功写入。页面提供对应版本才可沿用旧前缀。
#[derive(Default)]
struct Fixture {
    revision: u64,
    saved: String,
    committed: Option<fs::File>,
}

impl Fixture {
    fn write(
        &mut self,
        dir: &Path,
        input: String,
        base: Option<u64>,
        interrupt: bool,
        file_backed: bool,
        prefer_clone: bool,
    ) -> io::Result<serde_json::Value> {
        let started = Instant::now();
        let bytes = input.len();
        let delta = base.is_some_and(|v| v != 0);
        if delta {
            let valid = if file_backed {
                self.committed.is_some()
            } else {
                self.saved.ends_with("]}")
            };
            if base != Some(self.revision) || !valid || !input.starts_with(',') {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "合成稿前缀已失效",
                ));
            }
        }
        let page = if delta && !file_backed {
            let mut page = std::mem::take(&mut self.saved);
            page.truncate(page.len() - 2);
            page.push_str(&input);
            page
        } else {
            input
        };
        if !page.ends_with("]}") || page.len() as u64 > LIMIT {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "无效的合成稿"));
        }
        let disk = Instant::now();
        let prefix = if file_backed && delta {
            self.committed.as_mut()
        } else {
            None
        };
        let (file, size, costs) = replace(
            &dir.join("fixture.json"),
            page.as_bytes(),
            interrupt,
            prefix,
            file_backed,
            prefer_clone,
        )?;
        let disk_us = disk.elapsed().as_micros() as u64;
        self.revision += 1;
        self.committed = if file_backed && base.is_some() {
            Some(file)
        } else {
            None
        };
        self.saved = if !file_backed && base.is_some() {
            page
        } else {
            String::new()
        };
        Ok(serde_json::json!({
           "revision": self.revision, "sentBytes": bytes, "pageBytes": size,
           "cacheBytes":self.saved.capacity(), "fileBacked":self.committed.is_some(),
           "fileCosts":costs,"diskUs": disk_us, "rustUs": started.elapsed().as_micros() as u64
        }))
    }
}

enum Stored {
    Opened {
        writer: u64,
        request: Option<String>,
        available: Vec<&'static str>,
    },
    Data(Option<String>),
    Measured(serde_json::Value),
}

#[tauri::command]
pub async fn record(
    app: tauri::AppHandle,
    action: String,
    data: Option<String>,
    writer: Option<u64>,
    base: Option<u64>,
    file_backed: Option<bool>,
    prefer_clone: Option<bool>,
    bytes: Option<bool>,
) -> Result<InvokeResponseBody, String> {
    let entered = clock_ms();
    if action == "clock" {
        return entered.to_string().body().map_err(|e| e.to_string());
    }
    let raw = bytes.unwrap_or(false) && data.is_none();
    // 刷盘可能跨过多个显示周期，避免与预览、确认争用异步执行线程。
    let value = tauri::async_runtime::spawn_blocking(move || {
        let worker = clock_ms();
        let fixture = app.state::<FixtureStore>();
        let dir = fixture.directory(&app)?;
        let resolved = clock_ms();
        // 新页面读取原稿前先等待已进入替换阶段的写入。仍在排队的旧请求须在触碰临时文件前退出。
        if action == "request" && data.is_none() {
            let mut state = fixture.writer.lock().map_err(|_| "实验文件队列中断")?;
            let request = access(dir, &action, None).map_err(|e| e.to_string())?;
            state.generation += 1;
            state.fixture = Fixture::default();
            state.drafts = None;
            state.database = None;
            // 文件名由宿主选择，自动化不能给出任意路径或切入普通试写区。
            let database = match &request {
                None => Some("handwriting.sqlite"),
                Some(text) => {
                    let input: serde_json::Value =
                        serde_json::from_str(text).map_err(|_| "实验请求无效")?;
                    matches!(
                        input["case"].as_str(),
                        Some(
                            "journal"
                                | "journalReopen"
                                | "journalHold"
                                | "journalRecover"
                                | "journalDense"
                                | "exchange"
                        )
                    )
                    .then_some("fixture-ink.sqlite")
                }
            };
            state.database = database.map(|name| dir.join(name));
            // 备用稿只在选中时读取，单份损坏不能阻断主稿启动。
            let available = ["trial", "replay", "copy1", "copy2"]
                .into_iter()
                .filter(|name| request.is_none() && dir.join(format!("{name}.json")).is_file())
                .collect();
            return Ok(Stored::Opened {
                writer: state.generation,
                request,
                available,
            });
        }
        if let Some(value) = data {
            let mut state = fixture.writer.lock().map_err(|_| "实验文件队列中断")?;
            if writer != Some(state.generation) || state.generation == 0 {
                return Err("页面已重载，拒绝旧页面写入".to_owned());
            }
            if matches!(action.as_str(), "measure-fixture" | "interrupt-measure") {
                fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                let started = clock_ms();
                let mut info = state
                    .fixture
                    .write(
                        dir,
                        value,
                        base,
                        action == "interrupt-measure",
                        file_backed.unwrap_or(false),
                        prefer_clone.unwrap_or(false),
                    )
                    .map_err(|e| e.to_string())?;
                drop(state);
                info["command"] = serde_json::json!({
                    "entered": entered, "worker": worker, "resolved": resolved,
                    "started": started, "finished": clock_ms()
                });
                return Ok(Stored::Measured(info));
            }
            if matches!(action.as_str(), "fixture" | "interrupt-fixture") {
                state.fixture.saved = String::new();
                state.fixture.committed = None;
            }
            return access(dir, &action, Some(&value))
                .map(Stored::Data)
                .map_err(|e| e.to_string());
        }
        access(dir, &action, None)
            .map(Stored::Data)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    match value {
        Stored::Opened {
            writer,
            request,
            available,
        } => serde_json::json!({ "writer": writer, "request": request, "available": available })
            .body()
            .map_err(|e| e.to_string()),
        Stored::Measured(mut info) => {
            info["command"]["resumed"] = clock_ms().into();
            info.to_string().body().map_err(|e| e.to_string())
        }
        Stored::Data(Some(text)) if raw => Ok(InvokeResponseBody::Raw(text.into_bytes())),
        Stored::Data(other) => other.body().map_err(|e| e.to_string()),
    }
}
