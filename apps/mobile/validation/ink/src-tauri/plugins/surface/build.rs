// 让 Lab 编译同一套原生视图，保留自己的回放、计量与证据入口。
fn shared(name: &str) {
    let from = std::path::Path::new("../../../../../src-tauri/plugins/ink-surface").join(name);
    println!("cargo:rerun-if-changed={}", from.display());
    let data = std::fs::read(from).expect("读取共享笔迹视图");
    if std::fs::read(name).ok().as_ref() != Some(&data) {
        std::fs::create_dir_all(std::path::Path::new(name).parent().unwrap()).unwrap();
        std::fs::write(name, data).unwrap();
    }
}

fn main() {
    match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("ios") => {
            shared("ios/InkABI/include/InkABI.h");
            shared("ios/InkABI/InkABI.c");
            shared("ios/Sources/InkView.swift");
        }
        Ok("android") => {
            shared("android/src/main/java/app/tauri/ink_surface/InkView.kt");
            shared("android/src/main/java/app/tauri/ink_surface/WebPen.kt");
        }
        _ => (),
    }
    tauri_plugin::Builder::new(&[])
        .android_path("android")
        .ios_path("ios")
        .build();
}
