use sha2::{Digest, Sha256};
use std::{fs, path::Path};

fn prepare_bundled_plugins() {
    let root = Path::new("../.ios-bundled");
    let config = Path::new("../ios-bundled-plugins.json");
    println!("cargo:rerun-if-changed={}", config.display());
    println!("cargo:rerun-if-changed={}", root.join("active").display());
    let hash = fs::read_to_string(root.join("active"))
        .expect("请先运行 pnpm --filter mobile check:ios-plugins");
    assert!(hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()));
    let dir = root.join(&hash).canonicalize().unwrap();
    println!("cargo:rerun-if-changed={}", dir.display());
    let digest = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    let data = fs::read(dir.join("catalog.json")).unwrap();
    assert_eq!(digest(&data), hash, "内置插件清单已改变");
    let catalog: serde_json::Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(catalog["appVersion"], env!("CARGO_PKG_VERSION"));
    assert_eq!(
        catalog["configHash"],
        digest(&fs::read(config).unwrap()),
        "内置插件选项已改变，请重新构建"
    );
    assert_eq!(
        catalog["shareHash"],
        digest(&fs::read(dir.join("share.json")).unwrap())
    );
    println!("cargo:rustc-env=TAU_BUNDLE_DIR={}", dir.display());
    println!("cargo:rustc-env=TAU_BUNDLE_HASH={hash}");
}

fn main() {
    println!("cargo:rustc-check-cfg=cfg(tau_mobile_ai)");
    println!("cargo:rerun-if-env-changed=TAU_MOBILE_ENABLE_AI");
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let ai_enabled = match std::env::var("TAU_MOBILE_ENABLE_AI")
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("1" | "true") => true,
        Some("0" | "false") => false,
        _ => target_os != "ios" || cfg!(feature = "ios-ai"),
    };
    if ai_enabled {
        println!("cargo:rustc-cfg=tau_mobile_ai");
    }
    if target_os == "ios" && !ai_enabled {
        prepare_bundled_plugins();
    }
    if target_os == "ios" {
        println!("cargo:rerun-if-changed=native-widget/ios");
        // SwiftPM 的清单在 macOS 上执行，不能继承 Xcode 的 iOS SDKROOT。
        let sdk_root = std::env::var_os("SDKROOT");
        std::env::remove_var("SDKROOT");
        swift_rs::SwiftLinker::new("10.15")
            .with_ios("13.0")
            .with_package("TauWidgetBridge", "native-widget/ios")
            .link();
        if let Some(sdk_root) = sdk_root {
            std::env::set_var("SDKROOT", sdk_root);
        }
    }
    // cargo test 的产物不带清单时，Windows 会把 comctl32 解析到 5.82 旧版，
    // tao 静态导入的 TaskDialogIndirect（仅 v6 提供）导致测试进程以 0xC0000139 启动失败；
    // 为测试目标嵌入 v6 依赖声明，应用产物的清单仍由 tauri-build 负责
    if target_os == "windows" {
        println!(
            "cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' \
             name='Microsoft.Windows.Common-Controls' version='6.0.0.0' \
             processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
    }
    tauri_build::build()
}
