// swift-tools-version:5.3
import PackageDescription

let package = Package(
  name: "tauri-plugin-ink-surface",
  platforms: [.iOS(.v13)],
  products: [.library(name: "tauri-plugin-ink-surface", type: .static, targets: ["tauri-plugin-ink-surface"])],
  dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
  targets: [
    .target(name: "InkABI", path: "InkABI"),
    .target(name: "tauri-plugin-ink-surface", dependencies: ["InkABI", .byName(name: "Tauri")], path: "Sources")
  ]
)
