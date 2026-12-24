mod records;
#[path = "../../../../src-tauri/src/ink_stream.rs"]
mod stream;
use serde_json::Value;
use tauri::State;
use tauri_plugin_ink_surface::Surface;

#[tauri::command]
async fn surface(state: State<'_, Surface<tauri::Wry>>, payload: Value) -> Result<Value, String> {
    #[cfg(target_os = "ios")]
    if payload["action"] == "transport" {
        // 与 probe 传相同的合成数组，在进入 Swift 前结束本次调用。
        let rows = payload["rows"].as_array().ok_or("缺少测量参数")?;
        return Ok(serde_json::json!({ "received": rows.len() }));
    }
    #[cfg(target_os = "android")]
    if payload["action"] == "ack" {
        let entered = records::clock_ms();
        let mut result = state.update(payload).await?;
        result["rustEntered"] = entered.into();
        result["rustResumed"] = records::clock_ms().into();
        return Ok(result);
    }
    state.update(payload).await
}

#[tauri::command]
async fn connect(
    state: State<'_, Surface<tauri::Wry>>,
    on_event: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    state
        .update(serde_json::json!({"action":"connect","onEvent":on_event}))
        .await
}

#[tauri::mobile_entry_point]
pub fn run() {
    tauri::Builder::default()
        .manage(records::FixtureStore::default())
        .plugin(tauri_plugin_ink_surface::init())
        .invoke_handler(tauri::generate_handler![
            surface,
            connect,
            records::record,
            records::draft
        ])
        .run(tauri::generate_context!())
        .expect("无法启动手写验证应用");
}
