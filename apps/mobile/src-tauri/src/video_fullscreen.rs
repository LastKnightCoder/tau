//! 播放器留在当前 WebView，原生窗口仅负责屏幕方向和系统栏。

#[tauri::command]
pub async fn set_video_fullscreen(
    window: tauri::WebviewWindow,
    enabled: bool,
    landscape: bool,
) -> Result<(), String> {
    #[cfg(mobile)]
    {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        window
            .with_webview(move |webview| {
                #[cfg(target_os = "android")]
                webview.jni_handle().exec(move |env, activity, _| {
                    use jni::objects::JValue;
                    let result = env
                        .call_method(
                            activity,
                            "setVideoFullscreen",
                            "(ZZ)V",
                            &[JValue::from(enabled), JValue::from(landscape)],
                        )
                        .map(|_| ())
                        .map_err(|err| {
                            let _ = env.exception_clear();
                            err.to_string()
                        });
                    let _ = sender.send(result);
                });
                #[cfg(target_os = "ios")]
                let _ = sender.send(ios::apply(webview, enabled, landscape));
            })
            .map_err(|err| err.to_string())?;
        receiver.await.map_err(|err| err.to_string())?
    }
    #[cfg(not(mobile))]
    {
        let _ = (window, enabled, landscape);
        Ok(())
    }
}

#[cfg(target_os = "ios")]
mod ios {
    use objc2::{available, msg_send, runtime::AnyObject, sel, AnyThread};
    use objc2_ui_kit::{
        UIInterfaceOrientationMask as Mask, UIViewController, UIWindowSceneGeometryPreferencesIOS,
    };
    use std::cell::Cell;

    #[derive(Clone, Copy)]
    struct WindowState {
        supported: Mask,
        preferred: Mask,
        status_hidden: bool,
        indicator_hidden: bool,
    }

    thread_local! {
        static PREVIOUS: Cell<Option<WindowState>> = const { Cell::new(None) };
    }

    pub fn apply(
        webview: tauri::webview::PlatformWebview,
        enabled: bool,
        landscape: bool,
    ) -> Result<(), String> {
        // with_webview 在主线程提供当前窗口的 TaoUIViewController。
        let controller = unsafe {
            webview
                .view_controller()
                .cast::<UIViewController>()
                .as_ref()
        }
        .ok_or("Missing iOS window controller")?;
        let object: &AnyObject = controller.as_ref();
        if ![
            sel!(setSupportedInterfaceOrientations:),
            sel!(setPrefersStatusBarHidden:),
            sel!(setPrefersHomeIndicatorAutoHidden:),
        ]
        .iter()
        .all(|&selector| object.class().responds_to(selector))
        {
            return Err("Unsupported iOS window controller".into());
        }
        let scene = controller
            .viewIfLoaded()
            .and_then(|view| view.window())
            .and_then(|window| window.windowScene());
        let state = if enabled {
            if PREVIOUS.get().is_none() {
                let supported = controller.supportedInterfaceOrientations();
                let preferred = if available!(ios = 16.0) {
                    scene
                        .as_ref()
                        .map(|scene| Mask(1 << scene.effectiveGeometry().interfaceOrientation().0))
                        .filter(|mask| supported.contains(*mask))
                        .unwrap_or(supported)
                } else {
                    supported
                };
                PREVIOUS.set(Some(WindowState {
                    supported,
                    preferred,
                    status_hidden: unsafe { msg_send![controller, prefersStatusBarHidden] },
                    indicator_hidden: controller.prefersHomeIndicatorAutoHidden(),
                }));
            }
            let target = if landscape {
                Mask::Landscape
            } else {
                Mask::Portrait
            };
            WindowState {
                supported: target,
                preferred: target,
                status_hidden: true,
                indicator_hidden: true,
            }
        } else if let Some(previous) = PREVIOUS.take() {
            previous
        } else {
            return Ok(());
        };
        unsafe {
            let _: () = msg_send![controller, setPrefersStatusBarHidden: state.status_hidden];
            let _: () =
                msg_send![controller, setPrefersHomeIndicatorAutoHidden: state.indicator_hidden];
            let _: () = msg_send![controller, setSupportedInterfaceOrientations: state.supported];
        }
        if available!(ios = 16.0) {
            controller.setNeedsUpdateOfSupportedInterfaceOrientations();
            if let Some(scene) = scene {
                let preferences =
                    UIWindowSceneGeometryPreferencesIOS::initWithInterfaceOrientations(
                        UIWindowSceneGeometryPreferencesIOS::alloc(),
                        state.preferred,
                    );
                scene.requestGeometryUpdateWithPreferences_errorHandler(&preferences, None);
            }
        }
        Ok(())
    }
}
