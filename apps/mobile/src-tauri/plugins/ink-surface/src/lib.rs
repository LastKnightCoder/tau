#[cfg(mobile)]
use serde_json::Value;
#[cfg(mobile)]
use tauri::Manager;
use tauri::{plugin::TauriPlugin, Runtime};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_ink_surface);

pub struct Surface<R: Runtime>(tauri::plugin::PluginHandle<R>);

impl<R: Runtime> Surface<R> {
    #[cfg(mobile)]
    pub async fn update(&self, payload: Value) -> Result<Value, String> {
        let call = self.0.run_mobile_plugin_async("update", payload);
        #[cfg(target_os = "ios")]
        let result = {
            use std::future::{poll_fn, Future};
            let mut call = std::pin::pin!(call);
            // Rust 工作线程没有 UIKit 的事件循环。每次 poll 都要在当前线程排空临时对象。
            poll_fn(|cx| objc2::rc::autoreleasepool(|_| call.as_mut().poll(cx))).await
        };
        #[cfg(target_os = "android")]
        let result = call.await;
        result.map_err(|e| e.to_string())
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("ink-surface")
        .setup(|app, api| {
            #[cfg(not(mobile))]
            let _ = (app, api);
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
