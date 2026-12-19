use serde_json::Value;
use tauri::{plugin::TauriPlugin, Manager, Runtime};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_ink_surface);

pub struct Surface<R: Runtime>(tauri::plugin::PluginHandle<R>);

impl<R: Runtime> Surface<R> {
    #[cfg(mobile)]
    pub async fn update(&self, payload: Value) -> Result<Value, String> {
        self.0
            .run_mobile_plugin_async("update", payload)
            .await
            .map_err(|e| e.to_string())
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("ink-surface")
        .setup(|app, api| {
            #[cfg(target_os = "ios")]
            let handle = api.register_ios_plugin(init_plugin_ink_surface)?;
            #[cfg(target_os = "android")]
            let handle =
                api.register_android_plugin("app.tauri.ink_surface", "InkSurfacePlugin")?;
            #[cfg(mobile)]
            app.manage(Surface(handle));
            Ok(())
        })
        .build()
}
