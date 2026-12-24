use serde_json::Value;
use tauri::ipc::Channel;

#[tauri::command]
pub async fn board_pen_connect(
    app: tauri::AppHandle,
    on_event: Channel<Value>,
) -> Result<Value, String> {
    dispatch(
        app,
        serde_json::json!({"action":"connect","onEvent":on_event}),
    )
    .await
}

#[tauri::command]
pub async fn board_pen_update(app: tauri::AppHandle, payload: Value) -> Result<Value, String> {
    match payload["action"].as_str() {
        Some("ack" | "layout") => dispatch(app, payload).await,
        _ => Err("不支持的笔输入操作".into()),
    }
}

#[cfg(mobile)]
async fn dispatch(app: tauri::AppHandle, payload: Value) -> Result<Value, String> {
    use tauri::Manager;
    app.state::<tauri_plugin_ink_surface::Surface<tauri::Wry>>()
        .update(payload)
        .await
}

#[cfg(not(mobile))]
async fn dispatch(_: tauri::AppHandle, _: Value) -> Result<Value, String> {
    Err("当前平台使用画布输入".into())
}
