use std::{
    fs,
    io::{self, Read, Seek, Write},
    path::Path,
    sync::Mutex,
    time::Instant,
};
use tauri::Manager;

const LIMIT: u64 = 24 * 1024 * 1024;

fn replace(
    path: &Path,
    bytes: &[u8],
    interrupt: bool,
    prefix: Option<&mut fs::File>,
    retain: bool,
) -> io::Result<(fs::File, u64)> {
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
    let mut file = fs::File::options()
        .write(true)
        .read(retain)
        .create(true)
        .truncate(true)
        .open(&temp)?;
    if let Some(previous) = prefix {
        // 保持已提交文件的句柄，避免一边替换路径一边读到另一份基线。
        previous.rewind()?;
        if io::copy(&mut previous.take(copy), &mut file)? != copy {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "合成稿前缀不完整",
            ));
        }
    }
    file.write_all(bytes)?;
    file.sync_all()?;
    if interrupt {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "已在替换测试文件之前中断",
        ));
    }
    fs::rename(temp, path)?;
    Ok((file, copy + bytes.len() as u64))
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
        if matches!(action, "request" | "trial" | "replay") {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "只读实验材料"));
        }
        replace(
            &path,
            value.as_bytes(),
            action == "interrupt-fixture",
            None,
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

// 只缓存隔离回放的最后一次成功写入。页面提供对应版本才可沿用旧前缀。
#[derive(Default)]
pub struct FixtureStore(Mutex<Fixture>);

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
    ) -> io::Result<String> {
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
        let (file, size) = replace(
            &dir.join("fixture.json"),
            page.as_bytes(),
            interrupt,
            prefix,
            file_backed,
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
           "diskUs": disk_us, "rustUs": started.elapsed().as_micros() as u64
        })
        .to_string())
    }
}

#[tauri::command]
pub async fn record(
    app: tauri::AppHandle,
    action: String,
    mut data: Option<String>,
    fixture: tauri::State<'_, FixtureStore>,
    base: Option<u64>,
    file_backed: Option<bool>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    let dir = app.path().app_data_dir().map(|dir| dir.join("files"));
    #[cfg(not(target_os = "android"))]
    let dir = app.path().document_dir();
    let dir = dir.map_err(|e| e.to_string())?;
    if let Some(value) = data.as_mut().filter(|_| {
        matches!(
            action.as_str(),
            "fixture" | "interrupt-fixture" | "measure-fixture" | "interrupt-measure"
        )
    }) {
        let mut store = fixture.inner().0.lock().map_err(|_| "实验文件队列中断")?;
        if matches!(action.as_str(), "measure-fixture" | "interrupt-measure") {
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            return store
                .write(
                    &dir,
                    std::mem::take(value),
                    base,
                    action == "interrupt-measure",
                    file_backed.unwrap_or(false),
                )
                .map(Some)
                .map_err(|e| e.to_string());
        }
        store.saved = String::new();
        store.committed = None;
        return access(&dir, &action, Some(value)).map_err(|e| e.to_string());
    }
    access(&dir, &action, data.as_deref()).map_err(|e| e.to_string())
}
