//! Time Manager 桌面端 —— Rust 外壳。
//!
//! 这个外壳**刻意保持最小**：前端完全复用 `apps/web`（见 ARCHITECTURE.md
//! 「Windows：Tauri 2 —— 复用 Web 代码打包，体积小」）。
//! 因此这里没有任何业务命令、没有插件 —— 只有启动窗口。
//!
//! 将来需要 Rust 侧能力时（本地缓存、自动更新、桌面通知），
//! 在这里 `.plugin(...)` 并补对应的权限声明（capabilities/default.json）。

/// 启动应用。
///
/// `mobile_entry_point` 属性是 Tauri 的约定，桌面端用不到，
/// 但保留它可以让同一份代码将来也能走移动端入口（Tauri 2 支持）。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("Tauri 应用启动失败");
}
