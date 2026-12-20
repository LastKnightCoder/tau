mod records;
mod stream;
use serde_json::Value;
use tauri::State;
use tauri_plugin_ink_surface::Surface;

#[tauri::command]
async fn surface(state: State<'_, Surface<tauri::Wry>>, payload: Value) -> Result<Value, String> {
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
        .invoke_handler(tauri::generate_handler![surface, connect, records::record])
        .run(tauri::generate_context!())
        .expect("无法启动手写验证应用");
}
