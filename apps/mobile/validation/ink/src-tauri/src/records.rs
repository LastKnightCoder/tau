use std::{
    fs,
    io::{self, Write},
    path::Path,
};
use tauri::Manager;

const LIMIT: u64 = 24 * 1024 * 1024;

fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if bytes.len() as u64 > LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "文件超过实验上限",
        ));
    }
    let temp = path.with_extension("pending");
    let mut file = fs::File::create(&temp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(temp, path)
}

fn access(dir: &Path, action: &str, data: Option<&str>) -> io::Result<Option<String>> {
    fs::create_dir_all(dir)?;
    let name = match action {
        "request" => "request.json",
        "report" => "report.json",
        "board" => "board.json",
        "page1" => "page1.json",
        "page2" => "page2.json",
        "trial" => "trial.json",
        "replay" => "replay.json",
        "fixture" => "fixture.json",
        "fixture1" => "fixture1.json",
        "fixture2" => "fixture2.json",
        "copy1" => "copy1.json",
        "copy2" => "copy2.json",
        "progress" => "progress.json",
        "diagnostics" => "diagnostics.json",
        _ => return Err(io::Error::new(io::ErrorKind::InvalidInput, "未知实验区")),
    };
    let path = dir.join(name);
    if let Some(value) = data {
        if matches!(action, "request" | "trial" | "replay") {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "只读实验材料"));
        }
        replace(&path, value.as_bytes())?;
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

#[tauri::command]
pub async fn record(
    app: tauri::AppHandle,
    action: String,
    data: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    let dir = app.path().app_data_dir().map(|dir| dir.join("files"));
    #[cfg(not(target_os = "android"))]
    let dir = app.path().document_dir();
    let dir = dir.map_err(|e| e.to_string())?;
    access(&dir, &action, data.as_deref()).map_err(|e| e.to_string())
}
